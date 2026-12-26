import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteFromAlpaca } from '../server/alpaca.ts';
import { optionSymbol } from '../shared/instruments.ts';
import { instrumentSchema } from '../server/ledger.ts';
test('Alpaca midpoint uses decimal math and provider time', () => {
  const t = new Date().toISOString();
  const q = quoteFromAlpaca({ bp: 0.1, ap: 0.2, t }, 'Alpaca indicative');
  assert.equal(q.price, '0.15');
  assert.equal(q.asOf, t);
  assert.match(q.source, /indicative/);
});
test('invalid/missing/crossed quotes are rejected, not replaced with zero', () => {
  for (const q of [
    null,
    { bp: 10, ap: 9 },
    { bp: 0, ap: 0 },
    { bp: 1, ap: 2, t: 'invalid' },
    { bp: Infinity, ap: 2 },
  ])
    assert.throws(() => quoteFromAlpaca(q, 'test'));
});
test('OCC option symbols preserve exact strike precision', () => {
  assert.equal(optionSymbol('AAPL', '2026-12-18', '100.125', 'call'), 'AAPL261218C00100125');
  assert.equal(optionSymbol('SPY', '2026-12-18', '600', 'put'), 'SPY261218P00600000');
  assert.throws(() => optionSymbol('AAPL', '2026-12-18', '1.0001', 'call'));
});
test('Alpaca option symbol must identify the stated contract', () => {
  const i = {
    id: 'test',
    label: 'AAPL call',
    kind: 'option',
    provider: 'alpaca',
    providerId: 'AAPL261218C00100000',
    expiry: '2026-12-18',
    strike: '100',
    optionType: 'call',
    multiplier: '100',
  };
  assert.equal(instrumentSchema.safeParse(i).success, true);
  assert.equal(instrumentSchema.safeParse({ ...i, strike: '101' }).success, false);
});
