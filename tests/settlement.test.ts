import test from 'node:test';
import assert from 'node:assert/strict';
import { calculate as ledger, type Event } from '../server/ledger.ts';
const terms = { stake: '100', rebuyBelow: '20' };
const calculate = (events: Event[], quotes?: Parameters<typeof ledger>[2], now?: number) =>
  ledger(events, terms, quotes, now);
const k = (outcome = 'yes') => ({
  id: `kalshi:KX-A:${outcome}`,
  label: 'KX-A',
  kind: 'prediction' as const,
  multiplier: '1',
  currency: 'USD' as const,
  provider: 'kalshi' as const,
  providerId: 'KX-A',
  outcome: outcome as 'yes' | 'no',
});
let n = 0;
const ev = (data: any): Event => ({
  id: String(++n),
  userId: 'u',
  publishedAt: new Date(Date.UTC(2026, 9, 1, 0, n)).toISOString(),
  data,
});
const trade = (quantity: string, price: string, fee = '0', outcome = 'yes') =>
  ev({
    type: 'trade',
    instrument: k(outcome),
    quantity,
    price,
    fee,
    platform: 'Kalshi',
    executedAt: '2026-10-01T00:00:00Z',
    note: '',
  });
const q = (price: string, source = 'Kalshi settlement') => ({
  'kalshi:KX-A:yes': { price, asOf: '2026-11-01T00:00:00Z', source, quality: 'market' as const },
});
const start = ev({ type: 'initial', amount: '100', note: '' });

test('Winning Kalshi long settles to cash at $1 and leaves holdings', () => {
  const p = calculate([start, trade('20', '0.25', '0.5')], q('1'));
  assert.equal(p.cash, '114.5');
  assert.equal(p.holdings.length, 0);
  assert.equal(p.equity, '114.5');
  assert.equal(p.settled.length, 1);
  assert.equal(p.settled[0].proceeds, '20');
  assert.equal(p.settled[0].realized, '15');
});
test('Losing Kalshi long settles to zero; cash keeps only the remaining balance', () => {
  const p = calculate([start, trade('40', '0.5')], q('0'));
  assert.equal(p.cash, '80');
  assert.equal(p.holdings.length, 0);
  assert.equal(p.equity, '80');
  assert.equal(p.settled[0].realized, '-20');
});
test('Partly sold position settles only the remaining contracts', () => {
  const p = calculate([start, trade('10', '0.4'), trade('-4', '0.6')], q('1'));
  assert.equal(p.cash, '104.4');
  assert.equal(p.settled[0].quantity, '6');
  assert.equal(p.equity, '104.4');
});
test('Short Kalshi position pays out on settlement', () => {
  const p = calculate([start, trade('-10', '0.3')], q('1'));
  assert.equal(p.cash, '93');
  assert.equal(p.holdings.length, 0);
});
test('Fully self-reported sale is not settled twice', () => {
  const p = calculate([start, trade('10', '0.4'), trade('-10', '1')], q('1'));
  assert.equal(p.cash, '106');
  assert.equal(p.settled.length, 0);
});
test('Live bid quotes do not settle; equity matches before and after settlement', () => {
  const events = [start, trade('10', '0.4')];
  const live = calculate(events, q('0.97', 'Kalshi outcome bid'));
  assert.equal(live.holdings.length, 1);
  assert.equal(live.cash, '96');
  assert.equal(live.settled.length, 0);
  assert.equal(
    calculate(events, q('1')).equity,
    calculate(events, {
      'kalshi:KX-A:yes': { price: '1', asOf: 'x', source: 'Kalshi outcome bid', quality: 'market' },
    }).equity,
  );
});
import { tradeBook } from '../server/ledger.ts';
test('Trade book shows paid vs. now/sold values and a settlement row', () => {
  const a = trade('10', '0.4'),
    b = trade('-4', '0.6'),
    c = trade('5', '0.5', '0', 'yes');
  const { values, settlements } = tradeBook([start, a, b, c], q('1'), {
    'kalshi:KX-A:yes': '2026-11-02T00:00:00Z',
  });
  assert.equal(values[a.id].total, '4');
  assert.equal(values[a.id].status, 'settled');
  assert.equal(values[a.id].current, '6');
  assert.equal(values[b.id].action, 'closed');
  assert.equal(values[b.id].total, '2.4');
  assert.equal(values[b.id].basis, '1.6');
  assert.equal(values[c.id].current, '5');
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0].quantity, '11');
  assert.equal(settlements[0].proceeds, '11');
  assert.equal(settlements[0].at, '2026-11-02T00:00:00Z');
  assert.equal(Number(settlements[0].realized), 11 - (6 * 0.4 + 2.5));
});
test('Trade book: closed positions show no current value; live positions are not settled', () => {
  const a = trade('10', '0.4'),
    b = trade('-10', '0.7');
  const closed = tradeBook([start, a, b], q('0.9', 'Kalshi outcome bid'));
  assert.equal(closed.values[a.id].status, 'closed');
  assert.equal(closed.values[a.id].current, null);
  assert.equal(closed.settlements.length, 0);
  const open = tradeBook([start, a], q('0.9', 'Kalshi outcome bid'));
  assert.equal(open.values[a.id].status, 'open');
  assert.equal(open.values[a.id].current, '9');
});
import { positionBook } from '../server/ledger.ts';
test('Positions: a settled Kalshi buy is one entry with bought and settled dates', () => {
  const a = trade('91.3', '0.158');
  const [p, ...rest] = positionBook([start, a], q('1'), {
    'kalshi:KX-A:yes': '2026-10-25T18:00:00Z',
  });
  assert.equal(rest.length, 0);
  assert.equal(p.status, 'settled');
  assert.equal(p.openedAt, '2026-10-01T00:00:00Z');
  assert.equal(p.closedAt, '2026-10-25T18:00:00Z');
  assert.equal(p.openTotal, '14.4254');
  assert.equal(p.closeTotal, '91.3');
  assert.equal(Number(p.realized).toFixed(4), '76.8746');
  assert.equal(p.quantity, '0');
});
test('Positions: buys and sales of one round trip merge; partial sale stays open; reversal splits', () => {
  const a = trade('10', '0.4', '0.1'),
    b = trade('-4', '0.6'),
    c = trade('-6', '0.7'),
    d = trade('5', '0.5');
  const ps = positionBook([start, a, b, c, d], q('0.8', 'Kalshi outcome bid'));
  assert.equal(ps.length, 2);
  const closed = ps.find((p) => p.status === 'closed')!,
    open = ps.find((p) => p.status === 'open')!;
  assert.deepEqual(closed.tradeIds, [a.id, b.id, c.id]);
  assert.equal(closed.opens, 1);
  assert.equal(closed.closes, 2);
  assert.equal(closed.closeTotal, '6.6');
  assert.equal(Number(closed.realized).toFixed(2), '2.60');
  assert.equal(closed.fees, '0.1');
  assert.equal(open.currentValue, '4');
  assert.equal(open.unrealized, '1.5');
  const r = positionBook(
    [start, trade('2', '0.5'), trade('-5', '0.6')],
    q('0.6', 'Kalshi outcome bid'),
  );
  assert.equal(r.length, 2);
  assert.equal(r.find((p) => p.status === 'closed')!.side, 'long');
  assert.equal(r.find((p) => p.status === 'open')!.side, 'short');
  assert.equal(r.find((p) => p.status === 'open')!.quantity, '-3');
});
