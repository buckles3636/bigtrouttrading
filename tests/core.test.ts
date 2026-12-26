import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculate as ledger,
  eventSchema,
  type Entry,
  type Event,
  type Instrument,
} from '../server/ledger.ts';
import { normalizeName } from '../server/names.ts';
import { hashPassword, verifyPassword, equalSecret } from '../server/auth.ts';
import { rulesText, rulesVersion } from '../server/rules.ts';
const terms = { stake: '100', rebuyBelow: '20' };
const calculate = (events: Event[], quotes?: Parameters<typeof ledger>[2], now?: number) =>
  ledger(events, terms, quotes, now);
const e = (data: Entry): Event => ({
  id: crypto.randomUUID(),
  userId: 'u',
  publishedAt: new Date().toISOString(),
  data,
});
const initial = e({ type: 'initial', amount: '100', note: '' });
const stock: Instrument = {
  id: 'A',
  label: 'A',
  kind: 'stock',
  multiplier: '1',
  currency: 'USD',
  provider: 'manual',
  providerId: '',
};
const trade = (quantity: string, price: string, fee = '0', instrument = stock) =>
  e({
    type: 'trade',
    instrument,
    quantity,
    price,
    fee,
    platform: 'test',
    executedAt: new Date().toISOString(),
    note: '',
  });
const marks = (price: string) => ({
  A: { price, asOf: new Date().toISOString(), source: 'test', quality: 'manual' as const },
});
test('legitimate names pass', () => {
  for (const n of ['Odessa Quill', 'Marlow Finch', 'Anne-Marie', 'O’Connor', 'José García', '李明'])
    assert.ok(normalizeName(n).name);
  assert.equal(normalizeName(' MARLOW ').key, 'marlow');
});
test('joke, impersonation, numeric, emoji and markup names fail', () => {
  for (const n of [
    'Admin',
    'Big Trout',
    'Ben Dover',
    'fuck',
    'Marlow123',
    '🚀',
    '<script>',
    'aaaaaa',
    'Marlow\u200b',
  ])
    assert.throws(() => normalizeName(n));
});
test('passwords are salted and registration secret comparison is exact', async () => {
  const a = await hashPassword('LongPersonalPassword'),
    b = await hashPassword('LongPersonalPassword');
  assert.notEqual(a, b);
  assert.equal(await verifyPassword('LongPersonalPassword', a), true);
  assert.equal(await verifyPassword('wrong', a), false);
  assert.equal(equalSecret('a', 'a'), true);
  assert.equal(equalSecret('a', 'b'), false);
});
test('supplied rebuy example yields negative 45 dollars', () => {
  const p = calculate([
    initial,
    e({ type: 'fee', amount: '85', note: '' }),
    e({ type: 'rebuy', amount: '85', note: '' }),
    e({ type: 'income', amount: '40', note: '' }),
  ]);
  assert.equal(p.capital, '185');
  assert.equal(p.equity, '140');
  assert.equal(p.profit, '-45');
});
test('short proceeds offset liability; buy to cover realizes correct profit', () => {
  let p = calculate([initial, trade('-2', '10')], marks('12'));
  assert.equal(p.equity, '96');
  assert.equal(p.profit, '-4');
  p = calculate([initial, trade('-2', '10'), trade('2', '8')]);
  assert.equal(p.profit, '4');
});
test('option multiplier and fees counted once', () => {
  const option = {
    ...stock,
    kind: 'option' as const,
    multiplier: '100',
    expiry: '2026-12-18',
    strike: '100',
    optionType: 'call' as const,
  };
  const p = calculate([initial, trade('1', '0.5', '1', option)], marks('0.6'));
  assert.equal(p.equity, '109');
  assert.equal(p.fees, '1');
  assert.equal(p.profit, '9');
});
test('withdrawn funds return without new capital or double count', () => {
  const p = calculate([
    initial,
    e({ type: 'withdrawal', amount: '40', note: '' }),
    e({ type: 'return', amount: '30', note: '' }),
  ]);
  assert.equal(p.capital, '100');
  assert.equal(p.withdrawn, '10');
  assert.equal(p.equity, '90');
  assert.equal(p.profit, '0');
  assert.throws(() => calculate([initial, e({ type: 'return', amount: '1', note: '' })]));
});
test('partial close and reversal preserve cost basis and equity', () => {
  const p = calculate(
    [initial, trade('4', '10'), trade('-2', '15'), trade('-4', '12')],
    marks('11'),
  );
  assert.equal(p.equity, '116');
  assert.equal(p.holdings[0].quantity, '-2');
  assert.equal(p.holdings[0].averageEntry, '12');
  assert.equal(p.holdings[0].realized, '14');
});
test('missing prices never become zero or entry-price marks', () => {
  const p = calculate([initial, trade('1', '10')]);
  assert.equal(p.equity, null);
  assert.equal(p.profit, null);
  assert.equal(p.holdings[0].stale, true);
});
test('invalid decimals, instrument metadata and duplicate capital rejected', () => {
  assert.equal(eventSchema.safeParse({ type: 'fee', amount: 'NaN' }).success, false);
  assert.throws(() => calculate([initial, initial]));
  assert.throws(() =>
    calculate([initial, trade('1', '1'), trade('1', '1', '0', { ...stock, multiplier: '100' })]),
  );
});
test('all numbered rules are available for consent, with every placeholder filled', () => {
  for (let i = 1; i <= 14; i++) assert.ok(rulesText.includes(`## ${i}.`));
  assert.equal(rulesVersion.length, 64);
  assert.ok(rulesText.includes('$20 Rebuy Rule'));
  assert.ok(!rulesText.includes('{{'));
});

test('withdrawn cash remains prize assets and prevents a false rebuy trigger', () => {
  const p = calculate([initial, e({ type: 'withdrawal', amount: '90', note: '' })]);
  assert.equal(p.equity, '10');
  assert.equal(p.prizeValue, '100');
  assert.equal(p.rebuyRequired, false);
  assert.equal(p.profit, '0');
});
test('rebuy threshold uses total equity plus retained withdrawals', () => {
  const p = calculate([initial, e({ type: 'fee', amount: '85', note: '' })]);
  assert.equal(p.prizeValue, '15');
  assert.equal(p.rebuyRequired, true);
});
test('Voiding a mistaken trade reverses its cash, fee and holding effects', () => {
  const t = {
    ...trade('2', '10', '1'),
    voidedAt: new Date().toISOString(),
    voidReason: 'Wrong quantity',
  };
  const p = calculate([initial, t], marks('12'));
  assert.equal(p.cash, '100');
  assert.equal(p.fees, '0');
  assert.equal(p.holdings.length, 0);
  assert.equal(p.profit, '0');
});
test('Voiding an earlier buy preserves subsequent trades including short exposure', () => {
  const t = { ...trade('2', '10'), voidedAt: new Date().toISOString() };
  const p = calculate([initial, t, trade('-1', '12')], marks('12'));
  assert.equal(p.holdings[0].quantity, '-1');
  assert.equal(p.equity, '100');
});

test('buy-in numbers count recorded contributions, not dollar multiples or withdrawn returns', () => {
  const rebuy = e({ type: 'rebuy', amount: '85', note: '' });
  assert.equal(calculate([initial]).buyInNumber, 1);
  const p = calculate([initial, e({ type: 'fee', amount: '85', note: '' }), rebuy]);
  assert.equal(p.buyInNumber, 2);
  assert.equal(p.capital, '185');
  assert.equal(p.rebuyRequired, false);
  assert.equal(p.rebuyAmount, null);
  assert.equal(
    calculate([initial, { ...rebuy, voidedAt: new Date().toISOString() }]).buyInNumber,
    1,
  );
  assert.equal(
    calculate([
      initial,
      e({ type: 'withdrawal', amount: '20', note: '' }),
      e({ type: 'return', amount: '20', note: '' }),
    ]).buyInNumber,
    1,
  );
  assert.equal(calculate([initial, rebuy, rebuy]).buyInNumber, 3);
});
test('rebuy amount restores total competition value to exactly 100 only below 20 with fresh marks', () => {
  assert.equal(
    calculate([initial, e({ type: 'fee', amount: '80', note: '' })]).rebuyRequired,
    false,
  );
  const p = calculate([
    initial,
    e({ type: 'fee', amount: '85', note: '' }),
    e({ type: 'withdrawal', amount: '5', note: '' }),
  ]);
  assert.equal(p.rebuyAmount, '85');
  assert.equal(p.rebuyRequired, true);
  const missing = calculate([initial, trade('1', '95')]);
  assert.equal(missing.rebuyRequired, null);
  assert.equal(missing.rebuyAmount, null);
  const stale = calculate([initial, trade('1', '95')], {
    A: { price: '1', asOf: '2020-01-01T00:00:00Z', source: 'test', quality: 'manual' },
  });
  assert.equal(stale.rebuyRequired, null);
  assert.equal(stale.rebuyAmount, null);
});
