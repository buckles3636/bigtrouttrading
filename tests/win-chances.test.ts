import assert from 'node:assert/strict';
import test from 'node:test';
import type { Instrument } from '../server/ledger.ts';
import {
  countsAtResult,
  loadContract,
  marketChance,
  publicChances,
  refreshContracts,
  resultsClose,
  winChances,
  type Contract,
} from '../server/win-chances.ts';
import { loadConfig } from '../server/config.ts';
import { checkBundledRules, renderRules } from '../server/rules.ts';
import { percent } from '../src/components/percent.ts';

const END = '2026-12-29T18:15:00Z',
  schedule = { end: END, resultsUntil: '2026-12-30T06:00:00Z' },
  after = Date.parse(END) + 60000;
const contract = (market: string, chance: number, event = market): Contract => ({
  endsAt: Date.parse('2026-12-30T03:00:00Z'),
  legs: [{ market, event, side: 'yes', chance }],
  paid: null,
});
const near = (actual: number | undefined, expected: number) =>
  assert.ok(Math.abs(actual! - expected) < 1e-9, `${actual} is not ${expected}`);

test('chances follow from every combination of open results', () => {
  const combo: Contract = {
    ...contract('A', 0.6),
    legs: [
      { market: 'A', event: 'A', side: 'yes', chance: 0.6 },
      { market: 'B', event: 'B', side: 'no', chance: 0.5 },
    ],
  };
  const won = winChances([
    { id: 'leader', settledProfit: 100, bets: [] },
    {
      id: 'game',
      settledProfit: 0,
      bets: [{ quantity: 200, no: false, contract: contract('G', 0.5) }],
    },
    { id: 'combo', settledProfit: 0, bets: [{ quantity: 900, no: false, contract: combo }] },
    { id: 'last', settledProfit: -50, bets: [] },
  ]);
  near(won.get('combo'), 0.3);
  near(won.get('game'), 0.35);
  near(won.get('leader'), 0.35);
  assert.equal(won.get('last'), 0);
});
test('two sides of one game never win together, and a tie is shared', () => {
  const side = (id: string, chance: number) => ({
    id,
    settledProfit: 0,
    bets: [{ quantity: 10, no: false, contract: contract(id, chance, 'GAME') }],
  });
  const won = winChances([side('home', 0.6), side('away', 0.4)], () => true);
  near(won.get('home'), 0.6);
  near(won.get('away'), 0.4);
  const tied = winChances([
    { id: 'a', settledProfit: 5, bets: [] },
    { id: 'b', settledProfit: 5, bets: [] },
  ]);
  near(tied.get('a'), 0.5);
});
test('NO bets, short bets and known results count correctly', () => {
  const known = { ...contract('K', 0.5), paid: 1 };
  const won = winChances([
    {
      id: 'no',
      settledProfit: 0,
      bets: [{ quantity: 10, no: true, contract: contract('G', 0.2) }],
    },
    { id: 'short', settledProfit: 9, bets: [{ quantity: -5, no: false, contract: known }] },
  ]);
  near(won.get('no'), 0.8);
  near(won.get('short'), 0.2);
});
test('many open bets are sampled, the same way every time', () => {
  const contenders = Array.from({ length: 16 }, (_, i) => ({
    id: String(i),
    settledProfit: i / 1000,
    bets: [{ quantity: 10, no: false, contract: contract('M' + i, 0.5) }],
  }));
  const won = winChances(contenders);
  near(
    [...won.values()].reduce((a, b) => a + b),
    1,
  );
  assert.deepEqual(won, winChances(contenders));
});
test('market prices become chances', () => {
  near(marketChance({ yes_bid_dollars: '0.5100', yes_ask_dollars: '0.5200' }), 0.515);
  near(
    marketChance({
      yes_bid_dollars: '0.0000',
      yes_ask_dollars: '1.0000',
      last_price_dollars: '0.9000',
    }),
    0.9,
  );
  assert.equal(marketChance({ result: 'no', last_price_dollars: '0.9' }), 0);
});

const markets: Record<string, object> = {
  COMBO: {
    ticker: 'COMBO',
    event_ticker: 'COMBO',
    status: 'active',
    result: '',
    expected_expiration_time: '2026-12-30T08:00:00Z',
    mve_selected_legs: [
      { market_ticker: 'L1', side: 'yes' },
      { market_ticker: 'L2', side: 'no' },
    ],
  },
  L1: {
    ticker: 'L1',
    event_ticker: 'E1',
    expected_expiration_time: '2026-12-30T05:00:00Z',
    yes_bid_dollars: '0.5000',
    yes_ask_dollars: '0.5000',
  },
  L2: {
    ticker: 'L2',
    event_ticker: 'E2',
    expected_expiration_time: '2026-12-30T01:00:00Z',
    result: 'no',
  },
  LATER: {
    ticker: 'LATER',
    event_ticker: 'E3',
    expected_expiration_time: '2027-02-01T00:00:00Z',
    yes_bid_dollars: '0.2000',
    yes_ask_dollars: '0.2200',
  },
};
const kalshi = (async (url: string) => {
  const [kind, id] = String(url).split('/').slice(-2);
  return kind === 'events'
    ? Response.json({ event: { mutually_exclusive: false } })
    : markets[id]
      ? Response.json({ market: markets[id] })
      : new Response('{}', { status: 404 });
}) as typeof fetch;

test('a combo ends with its last game, and only bets that finish in time count at their result', async () => {
  const combo = await loadContract('COMBO', kalshi);
  assert.equal(combo.endsAt, Date.parse('2026-12-30T05:00:00Z'));
  assert.equal(combo.paid, null);
  assert.equal(countsAtResult(combo, schedule), true);
  assert.equal(countsAtResult(await loadContract('LATER', kalshi), schedule), false);
  assert.equal(countsAtResult(combo, { end: END, resultsUntil: END }), false);
  assert.equal(resultsClose({ end: END, resultsUntil: END }), Date.parse(END));
});
test('chances appear only after the end and once every open bet is known', async () => {
  const holding = (providerId: string, quantity: string, value: string) => ({
    instrument: {
      id: providerId,
      label: providerId,
      kind: 'prediction',
      provider: 'kalshi',
      providerId,
      outcome: 'yes',
    } as Instrument,
    quantity,
    value,
  });
  const portfolios = [
    { id: 'steady', profit: '50', holdings: [] },
    {
      id: 'hopeful',
      profit: '10',
      holdings: [holding('COMBO', '100', '20'), holding('LATER', '500', '5')],
    },
  ];
  assert.equal(publicChances(portfolios, schedule, Date.parse(END) - 1), null);
  assert.equal(publicChances(portfolios, schedule, after), null);
  await refreshContracts(portfolios, kalshi);
  assert.deepEqual(publicChances(portfolios, schedule, after), {
    players: [
      { id: 'steady', chance: 0.5 },
      { id: 'hopeful', chance: 0.5 },
    ],
    open: [{ playerId: 'hopeful', label: 'COMBO', chance: 0.5 }],
  });
  // Without a results window the standings at the end are final.
  assert.deepEqual(publicChances(portfolios, { end: END, resultsUntil: END }, after), {
    players: [
      { id: 'steady', chance: 1 },
      { id: 'hopeful', chance: 0 },
    ],
    open: [],
  });
});
test('the bundled rules cannot hide a results window', () => {
  const config = loadConfig({ COMPETITION_RESULTS_UNTIL: '2026-12-30T06:00:00Z' });
  assert.throws(() => checkBundledRules('End: {{end}}', config), /COMPETITION_RESULTS_UNTIL/);
  assert.match(renderRules('{{resultsUntil}}', config), /December 30, 2026/);
});
test('percentages never claim certainty early', () => {
  assert.deepEqual([0, 0.0004, 0.4931, 0.9996, 1].map(percent), [
    '0%',
    '<0.1%',
    '49.3%',
    '>99.9%',
    '100%',
  ]);
});
