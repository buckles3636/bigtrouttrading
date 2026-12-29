import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
      resultsUntil: '2026-12-29T18:00:00Z',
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
    { COMPETITION_RESULTS_UNTIL: '2026-12-29T17:00:00Z' },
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
test('the bundled rules state every setting, and a bundled file that does not is refused', () => {
  const env = { STAKE: '500', REBUY_BELOW: '50', COMPETITION_END: '2030-01-01T12:00:00Z' };
  const { text } = buildRules(loadConfig(env));
  assert.match(text, /\$500 /);
  assert.match(text, /\$50 Rebuy Rule/);
  assert.match(text, /End: January 1, 2030/);
  assert.throws(
    () => checkBundledRules('', loadConfig(env)),
    /STAKE, REBUY_BELOW, COMPETITION_END/,
  );
  // The operator's own file may word things however it likes.
  checkBundledRules('', loadConfig({ ...env, RULES_FILE: 'elsewhere/RULES.md' }));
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

test('setup.sh sets competition start and end to 12:00 in TIMEZONE', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'setup-env-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const fakeDocker = join(folder, 'docker');
  writeFileSync(fakeDocker, '#!/bin/sh\nexit 0\n');
  chmodSync(fakeDocker, 0o755);
  const root = resolve(import.meta.dirname, '..');
  const parseEnv = (file: string) =>
    Object.fromEntries(
      readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => /^[A-Z_]+=/.test(line))
        .map((line) => {
          const i = line.indexOf('=');
          return [line.slice(0, i), line.slice(i + 1)];
        }),
    );
  const clockIn = (iso: string, timeZone: string) =>
    new Date(iso)
      .toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' })
      .replace(/\u202f/g, ' ');

  for (const [name, args, tz] of [
    ['default', [], undefined],
    ['demo', ['--demo'], undefined],
    ['ny', [], 'America/New_York'],
  ] as const) {
    const envFile = join(folder, `${name}.env`);
    execFileSync('sh', [join(root, 'setup.sh'), ...args], {
      cwd: root,
      env: {
        PATH: `${folder}:${process.env.PATH}`,
        ENV_FILE: envFile,
        ...(tz ? { TIMEZONE: tz } : {}),
      },
    });
    const env = parseEnv(envFile);
    const zone = tz ?? 'America/Chicago';
    assert.equal(env.TIMEZONE, zone);
    assert.equal(clockIn(env.COMPETITION_START, zone), '12:00 PM');
    assert.equal(clockIn(env.COMPETITION_END, zone), '12:00 PM');
    assert.ok(Date.parse(env.COMPETITION_START) <= Date.now());
    assert.ok(Date.parse(env.COMPETITION_END) > Date.now());
  }
});
