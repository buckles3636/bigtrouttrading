// Drives the built site with a mocked API (no database). Optional argument: a screenshot folder.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { extname } from 'node:path';
import { chromium } from '@playwright/test';
import { eventSchema } from '../../server/ledger.ts';
const root = new URL('../../dist', import.meta.url).pathname,
  types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
const csp =
  "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const server = createServer((q, r) => {
  const p = root + (q.url === '/' ? '/index.html' : q.url.split('?')[0]);
  if (!existsSync(p)) {
    r.writeHead(404);
    return r.end();
  }
  r.writeHead(200, {
    'Content-Type': types[extname(p)] || 'application/octet-stream',
    'Content-Security-Policy': csp,
  });
  r.end(readFileSync(p));
}).listen(0);
const url = `http://localhost:${server.address().port}/`,
  id = '00000000-0000-4000-8000-000000000001';
const inst = {
  id: 'kalshi:GAME-GEN:yes',
  label: 'Gen.G wins (Worlds Final: Gen.G vs. Bilibili Gaming)',
  kind: 'prediction',
  multiplier: '1',
  currency: 'USD',
  provider: 'kalshi',
  providerId: 'GAME-GEN',
  outcome: 'yes',
};
const holding = {
  instrument: inst,
  quantity: '78.55',
  averageEntry: '0.5',
  realized: '0',
  value: '50',
  unrealized: '10',
  notional: '50',
  margin: null,
  leverage: null,
  quote: {
    price: '0.64',
    asOf: new Date().toISOString(),
    source: 'Kalshi outcome bid',
    quality: 'market',
  },
  stale: false,
};
const me = {
  id,
  name: 'Marlow Finch',
  cash: '50',
  capital: '100',
  withdrawn: '0',
  fees: '0',
  equity: '100',
  prizeValue: '100',
  buyInNumber: 1,
  rebuys: 0,
  invested: '50',
  rebuyTotal: '0',
  rebuyAmount: null,
  rebuyRequired: false,
  profit: '0',
  holdings: [holding],
  history: [],
  committedMargin: '0',
  uncommittedCash: '50',
  grossNotional: '50',
};
const event = {
  id: 'e1',
  userId: id,
  publishedAt: new Date().toISOString(),
  data: {
    type: 'trade',
    instrument: inst,
    quantity: '78.55',
    price: '0.5',
    fee: '0',
    platform: 'Robinhood ',
    executedAt: new Date().toISOString(),
    note: '',
  },
};
const pond = {
  needsRulesAcceptance: false,
  alpacaConfigured: true,
  me: { id, name: 'Marlow Finch', role: 'participant', player: true },
  portfolios: [me],
  tape: [event],
  tapeValues: {},
  settlements: [],
  serverTime: new Date().toISOString(),
  scoringStatus: 'x',
};
const markets = [
  {
    ticker: 'GAME-GEN',
    label: 'Gen.G wins',
    yesLabel: 'Gen.G',
    status: 'active',
    yesBid: '0.61',
    yesAsk: '0.62',
    noBid: '0.38',
    noAsk: '0.39',
  },
  {
    ticker: 'GAME-BLG',
    label: 'Bilibili wins',
    yesLabel: 'Bilibili Gaming',
    status: 'active',
    yesBid: '0.38',
    yesAsk: '0.39',
    noBid: '0.61',
    noAsk: '0.62',
  },
];
const sent = [],
  errors = [],
  b = await chromium.launch({ args: ['--no-sandbox'] }),
  shots = process.argv[2];
try {
  const c = await b.newContext({ viewport: { width: 390, height: 844 } }),
    p = await c.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  let fail = false;
  await p.route('**/api/**', async (r) => {
    const n = new URL(r.request().url()).pathname.split('/api/')[1],
      json = (d, status = 200) => r.fulfill({ status, json: d });
    if (n === 'events') {
      const body = r.request().postDataJSON();
      sent.push(body);
      if (fail) {
        fail = false;
        return json({ error: 'Try again' }, 400);
      }
      return json({ id: 'x' });
    }
    if (n === 'resolve-kalshi' && /BROKEN/.test(r.request().postData()))
      return json({ error: 'No contracts found.' }, 400);
    if (n === 'resolve-kalshi') return json({ markets, selected: null });
    if (n === 'coinbase-futures')
      return json({
        products: [{ id: 'BIP-20DEC30-CDE', label: 'BTC PERP', multiplier: '0.01', unit: 'BTC' }],
      });
    if (n === 'config')
      return json({
        sandbox: false,
        competition: {
          start: '2026-09-29T17:00:00Z',
          end: '2026-12-29T18:00:00Z',
          timezone: 'America/Chicago',
        },
        stake: '100',
        rebuyBelow: '20',
      });
    if (n === 'rules')
      return json({
        text: '# Rules',
        version: 'v',
        schedule: { start: '', end: '', timezone: '' },
      });
    return json(pond);
  });
  const last = () => {
    const d = eventSchema.parse(sent.at(-1).data);
    return d;
  };
  const open = () => p.getByRole('button', { name: '+ Publish a trade' }).click(),
    send = async () => {
      await p.getByRole('button', { name: 'Publish to the tape' }).click();
      await p.locator('.modal').waitFor({ state: 'detached' });
    };
  const fits = async () =>
    assert.equal(
      await p.evaluate(
        () =>
          document.documentElement.scrollWidth > innerWidth ||
          [...document.querySelectorAll('.modal')].some((m) => m.scrollWidth > m.clientWidth),
      ),
      false,
      'overflow',
    );
  await p.goto(url);
  await p
    .getByText('Competition ends Tuesday, December 29, 2026 at 12:00 PM Central')
    .or(p.getByText('The competition has ended.'))
    .waitFor();
  assert.doesNotMatch(await p.locator('body').innerText(), /\btax|roundup/i);
  await p.locator('.portfolio').first().waitFor();
  if (shots) await p.screenshot({ path: shots + '/home.png' });
  await open();
  await p.getByLabel('Kalshi link').fill('https://kalshi.com/s/m/BROKEN');
  await p.locator('.link-error').waitFor();
  assert.ok(
    await p.locator('.link-error').evaluate((e) => {
      const r = e.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight;
    }),
    'lookup error is on screen',
  );
  await p.getByRole('button', { name: 'Load contracts' }).waitFor();
  // Pasted share text loads by itself; tapping a side fills the ask; dollars become contracts.
  await p.getByLabel('Kalshi link').fill('Look: https://kalshi.com/s/m/GAME?r=abc');
  await p.getByRole('button', { name: 'YES Gen.G' }).click();
  assert.equal(await p.getByLabel(/^Price (\(|per)/).inputValue(), '0.62');
  await p.getByRole('button', { name: 'NO Gen.G' }).click();
  assert.equal(await p.getByLabel(/^Price (\(|per)/).inputValue(), '0.39');
  await p.getByRole('button', { name: 'YES Gen.G' }).click();
  await p.getByLabel(/^Price (\(|per)/).fill('63.6');
  assert.equal(await p.getByLabel('Number of contracts').count(), 1);
  assert.equal(await p.getByText(/Fees/).count(), 0);
  await p.getByText('How do I find my contracts').click();
  await p.getByText(/go to History/).waitFor();
  if (shots) await p.locator('.modal').screenshot({ path: shots + '/help.png' });
  await p.getByText('How do I find my contracts').click();
  await p.getByRole('button', { name: 'Enter dollars instead' }).click();
  await p.getByLabel('Dollars spent').fill('50');
  assert.match(
    await p.locator('.entry-preview').innerText(),
    /Buy 78\.61 contracts at 63\.6¢ = \$50\.00 · pays \$78\.61/,
  );
  await fits();
  if (shots) await p.locator('.modal').screenshot({ path: shots + '/buy.png' });
  fail = true;
  await p.getByRole('button', { name: 'Publish to the tape' }).click();
  await p.getByText('Try again').waitFor();
  const firstId = sent.at(-1).requestId;
  await send();
  assert.equal(sent.at(-1).requestId, firstId);
  let d = last();
  assert.deepEqual(
    [d.instrument.id, d.instrument.outcome, d.quantity, d.price, d.platform, d.fee],
    ['kalshi:GAME-GEN:yes', 'yes', '78.61', '0.636', 'Kalshi', '0'],
  );
  assert.match(d.note, /^Kalshi: https:\/\/kalshi/);
  // One-tap sell uses the exact held instrument, full size, live price and last platform.
  await p.getByRole('button', { name: 'My positions' }).click();
  assert.ok(
    await p
      .locator('.positions td')
      .first()
      .evaluate((e) => e.getBoundingClientRect().width <= innerWidth * 0.62),
    'long bet names wrap',
  );
  if (shots) await p.screenshot({ path: shots + '/positions.png' });
  await p.getByRole('button', { name: 'Sell', exact: true }).click();
  assert.match(
    await p.locator('.entry-preview').innerText(),
    /Sell 78\.55 at 64¢ = \$50\.27 · gain \$11\.00/,
  );
  await fits();
  if (shots) await p.locator('.modal').screenshot({ path: shots + '/sell.png' });
  await p.getByLabel('Quantity').fill('79');
  await p.getByRole('button', { name: 'Publish sale' }).click();
  await p.getByText('You only hold 78.55').waitFor();
  await p.getByRole('button', { name: /^All/ }).click();
  await p.getByRole('button', { name: 'Publish sale' }).click();
  await p.locator('.modal').waitFor({ state: 'detached' });
  d = last();
  assert.deepEqual([d.quantity, d.price, d.platform], ['-78.55', '0.64', 'Robinhood']);
  assert.deepEqual(d.instrument, inst);
  // Other instruments.
  const kind = (v) => p.getByLabel('What did you trade?').selectOption(v);
  await open();
  await kind('stock');
  await p.getByLabel(/^Ticker/).fill('aapl');
  await p.getByLabel(/^Price (\(|per)/).fill('200');
  await p.getByLabel('Number of shares').fill('.25');
  await p.getByLabel(/^Platform(?! name)/).selectOption('Robinhood');
  await send();
  d = last();
  assert.deepEqual([d.instrument.id, d.quantity], ['stock:alpaca:AAPL', '0.25']);
  await open();
  assert.equal(await p.getByLabel('What did you trade?').inputValue(), 'stock');
  assert.equal(await p.getByLabel(/^Platform(?! name)/).inputValue(), 'Robinhood');
  await kind('option');
  await p.getByLabel(/^Ticker/).fill('AAPL');
  await p.getByLabel('Expiry').fill('2027-01-15');
  await p.getByLabel('Strike').fill('250');
  await p.getByLabel(/^Price (\(|per)/).fill('1.2');
  await p.getByLabel('Number of contracts').fill('1');
  await p.getByLabel(/^Platform(?! name)/).selectOption('other');
  await p.getByLabel('Platform name').fill('tasty');
  await send();
  d = last();
  assert.deepEqual(
    [d.instrument.id, d.instrument.providerId, d.platform],
    ['option:AAPL:2027-01-15:call:250:100', 'AAPL270115C00250000', 'tasty'],
  );
  await open();
  await kind('crypto');
  await p.getByLabel(/^Coinbase pair/).fill('btc-usd');
  await p.getByRole('button', { name: 'Sell / short' }).click();
  await p.getByLabel('Number of units').fill('.001');
  await p.getByLabel(/^Price (\(|per)/).fill('90000');
  await send();
  d = last();
  assert.deepEqual(
    [d.instrument.id, d.quantity, d.platform],
    ['crypto:coinbase:BTC-USD', '-0.001', 'Coinbase'],
  );
  await open();
  await kind('perp');
  await p.getByLabel('Coinbase US perpetual contract').selectOption('BIP-20DEC30-CDE');
  await p.getByLabel(/^Underlying/).fill('90000');
  await p.getByLabel('Number of contracts').fill('1');
  assert.match(
    await p.locator('.entry-preview').innerText(),
    /notional \$900\.00 · Margin for new exposure \$90\.00 · 10\.00×/,
  );
  await send();
  d = last();
  assert.deepEqual([d.instrument.multiplier, d.leverage], ['0.01', '10']);
  await open();
  await p.getByRole('button', { name: 'Cash movement' }).click();
  await p.getByLabel('Type').selectOption('funding');
  await p.getByLabel(/^Funding/).fill('-1.5');
  await p.getByLabel('Notes').fill('funding paid');
  await send();
  d = last();
  assert.deepEqual([d.type, d.amount], ['funding', '-1.5']);
  assert.deepEqual(
    errors.filter((e) => !/400/.test(e)),
    [],
  );
  console.log('Trade entry browser checks passed:', sent.length, 'submissions');
} finally {
  await b.close();
  server.close();
}
