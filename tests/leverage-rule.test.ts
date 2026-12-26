import test from 'node:test';
import assert from 'node:assert/strict';
import { checkLeverageLimit } from '../server/leverage-rule.ts';
import { eventSchema, type Event } from '../server/ledger.ts';
const now = Date.now();
const i = {
  id: 'P',
  label: 'Perp',
  kind: 'perp',
  provider: 'coinbase_futures',
  providerId: 'BIP-20DEC30-CDE',
  multiplier: '0.01',
  currency: 'USD',
};
const entry = (q = '1', p = '100000', leverage = '10', extra = {}) =>
  eventSchema.parse({
    type: 'trade',
    instrument: i,
    quantity: q,
    price: p,
    leverage,
    platform: 'Test',
    executedAt: new Date(now).toISOString(),
    ...extra,
  });
const event = (data: any): Event => ({
  id: crypto.randomUUID(),
  userId: 'u',
  publishedAt: new Date(now).toISOString(),
  data,
});
const initial = event({ type: 'initial', amount: '100', note: '' });
const marks = {
  P: {
    price: '100000',
    asOf: new Date(now).toISOString(),
    source: 'test',
    quality: 'market' as const,
  },
};
test('Strictly below passes; equal or above total portfolio fails', () => {
  assert.doesNotThrow(() => checkLeverageLimit([initial], entry('1', '90000'), {}, now));
  assert.throws(() => checkLeverageLimit([initial], entry(), {}, now), /strictly less/);
  assert.throws(() => checkLeverageLimit([initial], entry('2'), {}, now));
});
test('Explicit margin cannot bypass the cap using a different leverage input', () => {
  assert.throws(() =>
    checkLeverageLimit([initial], entry('1', '100000', '100', { margin: '100' }), {}, now),
  );
  assert.doesNotThrow(() =>
    checkLeverageLimit([initial], entry('1', '100000', '10', { margin: '90' }), {}, now),
  );
});
test('Adds check resulting position and retained withdrawals remain portfolio value', () => {
  const e = event(entry('1', '100000', '20'));
  assert.throws(() => checkLeverageLimit([initial, e], entry('1', '100000', '20'), marks, now));
  assert.doesNotThrow(() =>
    checkLeverageLimit(
      [initial, event({ type: 'withdrawal', amount: '90', note: '' })],
      entry('1', '100000', '20'),
      {},
      now,
    ),
  );
});
test('Missing or stale marks block new exposure but allow close/reduction', () => {
  const events = [initial, event(entry())];
  assert.throws(() => checkLeverageLimit(events, entry(), {}, now), /fresh price/);
  assert.doesNotThrow(() => checkLeverageLimit(events, entry('-1'), {}, now));
  assert.throws(
    () =>
      checkLeverageLimit(
        events,
        entry(),
        { P: { ...marks.P, asOf: new Date(now - 300000).toISOString() } },
        now,
      ),
    /fresh price/,
  );
});
test('Reversals check new opposite margin and do not grandfather oversized new exposure', () => {
  assert.throws(
    () => checkLeverageLimit([initial, event(entry())], entry('-2'), marks, now),
    /strictly less/,
  );
  assert.doesNotThrow(() =>
    checkLeverageLimit([initial, event(entry())], entry('-2', '100000', '20'), marks, now),
  );
});
