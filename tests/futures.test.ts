import test from 'node:test';
import assert from 'node:assert/strict';
import { calculate as ledger, eventSchema, type Event, type Instrument } from '../server/ledger.ts';
import { futureMetadata } from '../server/coinbase-futures.ts';
const terms = { stake: '100', rebuyBelow: '20' };
const calculate = (events: Event[], quotes?: Parameters<typeof ledger>[2], now?: number) =>
  ledger(events, terms, quotes, now);
const instrument: Instrument = {
  id: 'perp:coinbase_futures:BIP-20DEC30-CDE',
  label: 'BTC Perp',
  kind: 'perp',
  provider: 'coinbase_futures',
  providerId: 'BIP-20DEC30-CDE',
  multiplier: '0.01',
  currency: 'USD',
};
const event = (data: any): Event => ({
  id: crypto.randomUUID(),
  userId: 'u',
  publishedAt: new Date().toISOString(),
  data: eventSchema.parse(data),
});
const initial = event({ type: 'initial', amount: '100' });
const trade = (quantity: string, price = '100000', extra: any = {}) =>
  event({
    type: 'trade',
    instrument,
    quantity,
    price,
    fee: '0',
    leverage: '10',
    platform: 'Coinbase',
    executedAt: new Date().toISOString(),
    ...extra,
  });
const marks = (price = '100000') => ({
  [instrument.id]: {
    price,
    asOf: new Date().toISOString(),
    source: 'test',
    quality: 'market' as const,
  },
});
test('Futures collateral stays in equity, notional is exposure and leverage is applied once', () => {
  const p = calculate([initial, trade('1')], marks());
  assert.equal(p.cash, '100');
  assert.equal(p.equity, '100');
  assert.equal(p.grossNotional, '1000');
  assert.equal(p.committedMargin, '100');
  assert.equal(p.uncommittedCash, '0');
  assert.equal(p.holdings[0].value, '0');
  assert.equal(p.holdings[0].leverage, '10');
  assert.equal(calculate([initial, trade('1')], marks('101000')).profit, '10');
});
test('Short futures profit when price falls', () => {
  const p = calculate([initial, trade('-1')], marks('99000'));
  assert.equal(p.equity, '110');
  assert.equal(p.cash, '100');
  assert.equal(p.holdings[0].notional, '990');
});
test('Partial close realizes only closed contracts and releases proportional margin', () => {
  const p = calculate([initial, trade('2'), trade('-1', '101000')], marks('102000'));
  assert.equal(p.cash, '110');
  assert.equal(p.committedMargin, '100');
  assert.equal(p.holdings[0].unrealized, '20');
  assert.equal(p.equity, '130');
});
test('Reversal releases old margin, realizes P&L and opens opposite exposure', () => {
  const p = calculate([initial, trade('1'), trade('-2', '101000')], marks('100000'));
  assert.equal(p.cash, '110');
  assert.equal(p.committedMargin, '101');
  assert.equal(p.holdings[0].quantity, '-1');
  assert.equal(p.equity, '120');
});
test('Fees and signed funding change equity exactly once', () => {
  const p = calculate([
    initial,
    trade('1', '100000', { fee: '1' }),
    event({ type: 'funding', amount: '-2', note: 'Coinbase funding debit' }),
    trade('-1', '101000', { fee: '1' }),
    event({ type: 'funding', amount: '0.5', note: 'Coinbase credit' }),
  ]);
  assert.equal(p.cash, '106.5');
  assert.equal(p.profit, '6.5');
  assert.equal(p.fees, '2');
  assert.equal(p.committedMargin, '0');
});
test('Explicit opening margin overrides leverage estimate', () => {
  const p = calculate([initial, trade('1', '100000', { margin: '125' })], marks());
  assert.equal(p.committedMargin, '125');
  assert.equal(p.holdings[0].leverage, '8');
  assert.equal(p.equity, '100');
});
test('Unknown futures price remains incomplete and missing opening margin is rejected', () => {
  assert.equal(calculate([initial, trade('1')]).equity, null);
  assert.throws(() => calculate([initial, trade('0.1')]));
  assert.throws(() => calculate([initial, trade('1', '100000', { leverage: undefined })]));
});
test('Voided futures do not leave margin or fees behind', () => {
  const t = { ...trade('1', '100000', { fee: '1' }), voidedAt: new Date().toISOString() };
  const p = calculate([initial, t]);
  assert.equal(p.equity, '100');
  assert.equal(p.committedMargin, '0');
  assert.equal(p.fees, '0');
});
test('Metadata accepts only US perpetual-style products with valid sizes', () => {
  const p = {
    product_id: 'BIP-20DEC30-CDE',
    product_type: 'FUTURE',
    price: '100000',
    future_product_details: {
      venue: 'cde',
      display_name: 'Bitcoin Perpetual',
      contract_size: '0.01',
      contract_root_unit: 'BTC',
    },
  };
  assert.equal(futureMetadata(p).multiplier, '0.01');
  assert.throws(() => futureMetadata({ ...p, product_type: 'SPOT' }));
  assert.throws(() =>
    futureMetadata({
      ...p,
      future_product_details: { ...p.future_product_details, contract_size: '0' },
    }),
  );
});
