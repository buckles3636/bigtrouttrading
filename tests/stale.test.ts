import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteStale, lastSessionOpen, marketOpen } from '../server/ledger.ts';
const stock = {
  id: 'stock:alpaca:VOO',
  label: 'VOO',
  kind: 'stock',
  multiplier: '1',
  currency: 'USD',
  provider: 'alpaca',
  providerId: 'VOO',
} as any;
const kalshi = {
  id: 'k',
  label: 'k',
  kind: 'prediction',
  multiplier: '1',
  currency: 'USD',
  provider: 'kalshi',
  providerId: 'K',
  outcome: 'yes',
} as any;
const q = (asOf: string) => ({ price: '1', asOf, source: 'x', quality: 'market' as const });
const t = (s: string) => Date.parse(s);
test('Session open is 9:30 New York, skipping weekends, across DST', () => {
  assert.equal(
    new Date(lastSessionOpen(t('2026-11-04T02:00:00Z'))).toISOString(),
    '2026-11-03T14:30:00.000Z',
  ); // Tue evening EST
  assert.equal(
    new Date(lastSessionOpen(t('2026-11-08T18:00:00Z'))).toISOString(),
    '2026-11-06T14:30:00.000Z',
  ); // Sunday → Friday
  assert.equal(
    new Date(lastSessionOpen(t('2026-10-05T12:00:00Z'))).toISOString(),
    '2026-10-02T13:30:00.000Z',
  ); // Mon pre-open EDT → Friday
  assert.equal(marketOpen(t('2026-11-04T15:00:00Z')), true);
  assert.equal(marketOpen(t('2026-11-04T21:30:00Z')), false);
});
test('Closing stock quote stays fresh overnight and over the weekend, but not into the next session', () => {
  assert.equal(quoteStale(stock, q('2026-11-03T21:00:00Z'), t('2026-11-04T02:00:00Z')), false);
  assert.equal(quoteStale(stock, q('2026-11-06T21:00:00Z'), t('2026-11-08T18:00:00Z')), false);
  assert.equal(quoteStale(stock, q('2026-11-06T21:00:00Z'), t('2026-11-09T15:00:00Z')), true); // Monday during session
  assert.equal(quoteStale(stock, q('2026-11-05T21:00:00Z'), t('2026-11-07T18:00:00Z')), true); // missed Friday
  assert.equal(quoteStale(stock, undefined, t('2026-11-07T18:00:00Z')), true);
});
test('Non-equity quotes keep the two-minute rule', () => {
  assert.equal(quoteStale(kalshi, q('2026-11-04T01:57:00Z'), t('2026-11-04T02:00:00Z')), true);
  assert.equal(quoteStale(kalshi, q('2026-11-04T01:59:00Z'), t('2026-11-04T02:00:00Z')), false);
});
