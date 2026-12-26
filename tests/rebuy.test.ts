import test from 'node:test';
import assert from 'node:assert/strict';
import { automaticRebuy } from '../server/rebuy.ts';
import { calculate as ledger, type Event, type Quote } from '../server/ledger.ts';
const terms = { stake: '100', rebuyBelow: '20' };
const calculate = (events: Event[], quotes?: Parameters<typeof ledger>[2], now?: number) =>
  ledger(events, terms, quotes, now);
const now = Date.parse('2026-11-13T06:00:00Z');
const event = (data: any): Event => ({
  id: crypto.randomUUID(),
  userId: 'u',
  publishedAt: new Date(now).toISOString(),
  data,
});
const initial = () => event({ type: 'initial', amount: '100', note: '' });
const fee = (amount: string) => event({ type: 'fee', amount, note: '' });
const client = () => ({ query: async () => ({ rows: [{ published_at: new Date(now) }] }) }) as any;
test('automatic rebuy persists cash and capital, leaves profit unchanged, and survives recovery without duplication', async () => {
  const events = [initial(), fee('85')];
  const p = await automaticRebuy(client(), 'u', events, {}, now);
  assert.equal(p.cash, '100');
  assert.equal(p.capital, '185');
  assert.equal(p.rebuyTotal, '85');
  assert.equal(p.profit, '-85');
  assert.equal(p.buyInNumber, 2);
  await automaticRebuy(client(), 'u', events, {}, now);
  assert.equal(events.length, 3);
  events.push(event({ type: 'income', amount: '40', note: '' }));
  const recovered = await automaticRebuy(client(), 'u', events, {}, now);
  assert.equal(recovered.equity, '140');
  assert.equal(recovered.rebuyTotal, '85');
  assert.equal(recovered.profit, '-45');
  events.push(fee('130'));
  const next = await automaticRebuy(client(), 'u', events, {}, now);
  assert.equal(next.equity, '100');
  assert.equal(next.rebuyTotal, '175');
  assert.equal(next.buyInNumber, 3);
});
test('threshold is strictly below 20 and includes retained withdrawals', async () => {
  for (const events of [
    [initial(), fee('80')],
    [initial(), event({ type: 'withdrawal', amount: '90', note: '' })],
  ]) {
    const size = events.length;
    await automaticRebuy(client(), 'u', events, {}, now);
    assert.equal(events.length, size);
  }
  const events = [initial(), fee('85'), event({ type: 'withdrawal', amount: '5', note: '' })];
  const p = await automaticRebuy(client(), 'u', events, {}, now);
  assert.equal(p.cash, '95');
  assert.equal(p.prizeValue, '100');
  assert.equal(p.rebuyTotal, '85');
});
test('negative and fractional values receive the exact amount and no second contribution', async () => {
  const events = [initial(), fee('162.451234')];
  const p = await automaticRebuy(client(), 'u', events, {}, now);
  assert.equal(p.cash, '100');
  assert.equal(p.rebuyTotal, '162.451234');
  assert.equal(p.profit, '-162.451234');
  assert.equal((await automaticRebuy(client(), 'u', events, {}, now)).buyInNumber, 2);
});
test('missing and stale prices cannot create automatic cash, fresh low prices can', async () => {
  const instrument = {
    id: 'asset',
    label: 'Asset',
    kind: 'crypto',
    multiplier: '1',
    currency: 'USD',
    provider: 'manual',
    providerId: '',
  };
  const trade = event({
    type: 'trade',
    instrument,
    quantity: '1',
    price: '95',
    fee: '0',
    platform: 'test',
    executedAt: new Date(now).toISOString(),
    note: '',
  });
  for (const marks of [
    {},
    { asset: { price: '1', asOf: '2020-01-01T00:00:00Z', source: 'test', quality: 'manual' } },
  ]) {
    const events = [initial(), trade];
    await automaticRebuy(client(), 'u', events, marks as Record<string, Quote>, now);
    assert.equal(events.length, 2);
  }
  const events = [initial(), trade];
  const marks = {
    asset: {
      price: '1',
      asOf: new Date(now).toISOString(),
      source: 'test',
      quality: 'manual' as const,
    },
  };
  const p = await automaticRebuy(client(), 'u', events, marks, now);
  assert.equal(p.equity, '100');
  assert.equal(p.cash, '99');
  assert.equal(p.rebuyTotal, '94');
});
test('voided mistakes and outside-competition observations do not create rebuys', async () => {
  const events = [initial(), { ...fee('90'), voidedAt: new Date(now).toISOString() }];
  await automaticRebuy(client(), 'u', events, {}, now);
  assert.equal(events.length, 2);
  for (const date of ['2026-09-01', '2026-12-30']) {
    const low = [initial(), fee('90')];
    await automaticRebuy(client(), 'u', low, {}, Date.parse(date));
    assert.equal(low.length, 2);
  }
  assert.equal(calculate(events).rebuyTotal, '0');
});
