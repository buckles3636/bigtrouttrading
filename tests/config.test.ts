import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../server/config.ts';
import { calculate, type Event } from '../server/ledger.ts';
import { buildRules, checkBundledRules, renderRules } from '../server/rules.ts';

const sandboxEnv = { APP_ENV: 'sandbox', DATABASE_URL: 'postgres://u:p@db/bigtrout_dev' };

test('sandbox refuses to run against the competition database', () => {
  assert.throws(() =>
    loadConfig({ APP_ENV: 'sandbox', DATABASE_URL: 'postgres://u:p@db/bigtrout' }),
  );
});
test('sandbox session is scoped to /dev, has its own names and is always open', () => {
  const config = loadConfig(sandboxEnv);
  assert.equal(config.cookieName, 'trout_sandbox_session');
  assert.equal(config.browserCookieName, 'trout_sandbox_browser');
  assert.equal(config.cookiePath, '/dev');
  assert.equal(config.schedule.end, '2100-01-01T00:00:00Z');
  assert.equal(config.competition.end, '2026-12-29T18:00:00Z');
});
test('an unset or blank environment keeps the running competition unchanged', () => {
  const blank = Object.fromEntries(
    ['COMPETITION_START', 'COMPETITION_END', 'TIMEZONE', 'STAKE', 'REBUY_BELOW', 'PORT'].map(
      (name) => [name, ''],
    ),
  );
  for (const env of [{}, blank]) {
    const config = loadConfig(env);
    assert.equal(config.sandbox, false);
    assert.equal(config.cookieName, 'trout_session');
    assert.equal(config.cookiePath, '/');
    assert.equal(config.port, 8100);
    assert.deepEqual(config.schedule, {
      timezone: 'America/Chicago',
      start: '2026-09-29T17:00:00Z',
      end: '2026-12-29T18:00:00Z',
    });
    assert.deepEqual(config.terms, { stake: '100', rebuyBelow: '20' });
  }
});
test('impossible settings stop the server', () => {
  for (const env of [
    { STAKE: '-5' },
    { REBUY_BELOW: '100' },
    { TIMEZONE: 'Mars/Olympus' },
    { COMPETITION_END: '2026-01-01T00:00:00Z' },
    { COMPETITION_START: 'tomorrow' },
  ])
    assert.throws(() => loadConfig(env), JSON.stringify(env));
});
test('configured stake and rebuy line drive the ledger', () => {
  const { terms } = loadConfig({ STAKE: '500', REBUY_BELOW: '50' });
  const event = (data: Event['data']): Event => ({
    id: crypto.randomUUID(),
    userId: 'u',
    publishedAt: new Date().toISOString(),
    data,
  });
  const portfolio = calculate(
    [
      event({ type: 'initial', amount: '500', note: '' }),
      event({ type: 'fee', amount: '460', note: '' }),
    ],
    terms,
  );
  assert.equal(portfolio.rebuyRequired, true);
  assert.equal(portfolio.rebuyAmount, '460');
});

// Players agree to a hash of the rules, so a file without placeholders must reach them unchanged.
test('a rules file without placeholders is served and hashed byte for byte', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rules-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const bytes = Buffer.from('# Rules\r\n\r\nStake $100 \u2014 {not a placeholder} \u9C52  \n\n');
  const path = join(folder, 'RULES.md');
  writeFileSync(path, bytes);
  const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex');

  const live = buildRules(loadConfig({ RULES_FILE: path }));
  assert.deepEqual(Buffer.from(live.text), bytes);
  assert.equal(live.version, sha256(bytes));
  const sandbox = buildRules(loadConfig({ ...sandboxEnv, RULES_FILE: path }));
  assert.ok(Buffer.from(sandbox.text).subarray(-bytes.length).equals(bytes));
  assert.equal(sandbox.version, sha256(Buffer.from(sandbox.text)));
});
test('bundled rules cannot be used with amounts or dates they do not state', () => {
  for (const [env, name] of [
    [{ STAKE: '500' }, 'STAKE'],
    [{ REBUY_BELOW: '50' }, 'REBUY_BELOW'],
    [{ COMPETITION_END: '2027-01-01T00:00:00Z' }, 'COMPETITION_END'],
    [{ TIMEZONE: 'Europe/London' }, 'TIMEZONE'],
  ] as const) {
    assert.throws(() => buildRules(loadConfig(env)), new RegExp(name));
    assert.throws(() => buildRules(loadConfig({ ...sandboxEnv, ...env })), new RegExp(name));
    // A template that states the setting, or the operator's own file, is accepted.
    checkBundledRules('{{stake}} {{rebuyBelow}} {{start}} {{end}}', loadConfig(env));
    checkBundledRules('', loadConfig({ ...env, RULES_FILE: 'docs/RULES-original.md' }));
  }
  buildRules(loadConfig({ COMPETITION_END: '2026-12-29T12:00:00-06:00', STAKE: '100.00' }));
});
test('rules placeholders are filled from the settings and typos are rejected', () => {
  const config = loadConfig({ STAKE: '250', TIMEZONE: 'America/Chicago' });
  assert.equal(
    renderRules('${{stake}} / ${{rebuyBelow}} until {{end}}', config),
    '$250 / $20 until December 29, 2026 at 12:00 PM CST',
  );
  assert.throws(() => renderRules('{{stkae}}', config), /Unknown rules placeholder/);
});
test('only a configured Alpaca key or flag turns live stock prices on', () => {
  assert.equal(loadConfig({ ALPACA_KEY: 'k' }).alpaca.configured, false);
  assert.equal(loadConfig({ ALPACA_KEY: 'k', ALPACA_SECRET: 's' }).alpaca.configured, true);
  assert.equal(loadConfig({ ALPACA_CONFIGURED: 'true' }).alpaca.configured, true);
});
