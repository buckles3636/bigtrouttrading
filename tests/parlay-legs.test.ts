import assert from 'node:assert/strict';
import test from 'node:test';
import Decimal from 'decimal.js';
import {
  buildLegInstrument,
  legInstrumentId,
  legProviderId,
  type KalshiLeg,
} from '../shared/instruments.ts';
import { americanOddsPayout, betToContracts } from '../shared/trade-entry.ts';
import { betLabel, loadBetNames, withBetNames } from '../server/bet-names.ts';
import { checkTrade } from '../server/entries.ts';
import { validateKalshiLegs } from '../server/kalshi.ts';
import {
  calculate,
  eventSchema,
  instrumentKey,
  positionBook,
  tradeBook,
  type Event,
  type Instrument,
  type Quote,
} from '../server/ledger.ts';
import { kalshiQuote, openPriceGroups } from '../server/pricing.ts';
import { publicTrade } from '../server/public-profile.ts';
import {
  countsAtResult,
  loadInstrumentContract,
  publicChances,
  refreshContracts,
  winChances,
  type Contract,
} from '../server/win-chances.ts';

const terms = { stake: '100', rebuyBelow: '20' };
const near = (actual: number | undefined, expected: number, eps = 1e-6) =>
  assert.ok(Math.abs((actual ?? NaN) - expected) < eps, `${actual} is not ${expected}`);

let seq = 0;
const ev = (data: Event['data'], userId = 'u'): Event => ({
  id: `e-${++seq}`,
  userId,
  publishedAt: new Date(Date.UTC(2026, 9, 1, 0, seq)).toISOString(),
  data,
});
const start = ev({ type: 'initial', amount: '100', note: '' });

test('American odds convert to contracts in both directions so cost matches stake and win pays payout', () => {
  // Negative odds: $50 at -110 pays $95.45 -> 95.45 contracts at 0.523834468308
  assert.equal(americanOddsPayout('50', '-110').toFixed(2), '95.45');
  const neg = betToContracts({ stake: '50', odds: '-110' });
  assert.equal(neg.quantity, '95.45');
  assert.equal(neg.payout, '95.45');
  assert.equal(new Decimal(neg.quantity).mul(neg.price).toFixed(2), '50.00');

  // Positive odds: $40 at +150 pays $100.00 -> 100 contracts at 0.4
  assert.equal(americanOddsPayout('40', '+150').toFixed(2), '100.00');
  const pos = betToContracts({ stake: '40', odds: '+150' });
  assert.equal(pos.quantity, '100');
  assert.equal(pos.price, '0.4');
  assert.equal(new Decimal(pos.quantity).mul(pos.price).toFixed(2), '40.00');

  // Even money in both signs
  assert.equal(betToContracts({ stake: '25', odds: '+100' }).price, '0.5');
  assert.equal(betToContracts({ stake: '25', odds: '-100' }).price, '0.5');

  // Explicit payout takes precedence
  const explicit = betToContracts({ stake: '30', payout: '77.50', odds: '+150' });
  assert.equal(explicit.quantity, '77.5');
  assert.equal(new Decimal(explicit.quantity).mul(explicit.price).toFixed(2), '30.00');

  // Reject invalid odds, zero stake, payout below stake
  for (const bad of ['0', '50', '-99', '99.5', 'abc'])
    assert.throws(() => americanOddsPayout('50', bad), bad);
  assert.throws(() => betToContracts({ stake: '0', odds: '-110' }));
  assert.throws(() => betToContracts({ stake: '50', payout: '40' }));
  assert.throws(() => betToContracts({ stake: '50' }));
});

test('Leg-based instrument schema enforces canonical IDs, bounds, tie rules and preserves old events', () => {
  const legA: KalshiLeg = { ticker: 'KX-A', outcome: 'yes', bet: 'Team A wins' };
  const legB: KalshiLeg = { ticker: 'KX-B', outcome: 'no', bet: 'Under 44.5' };
  const parlay1 = buildLegInstrument({ legs: [legA, legB] });
  const parlay2 = buildLegInstrument({
    legs: [
      { ticker: 'KX-B', outcome: 'no', bet: 'Different wording B' },
      { ticker: 'KX-A', outcome: 'yes', bet: 'Different wording A' },
    ],
  });
  assert.equal(parlay1.id, parlay2.id);
  assert.equal(parlay1.providerId, parlay2.providerId);
  assert.equal(instrumentKey(parlay1), instrumentKey(parlay2));

  const trade = (instrument: unknown, extra: Record<string, unknown> = {}) =>
    eventSchema.safeParse({
      type: 'trade',
      instrument,
      quantity: '95.45',
      price: '0.523834468308',
      fee: '0',
      platform: 'DraftKings',
      executedAt: '2026-10-01T18:00:00Z',
      note: '',
      ...extra,
    });

  assert.equal(trade(parlay1).success, true);

  // Single bet with tie + stakeBack
  const wholeLine = buildLegInstrument({
    legs: [
      {
        ticker: 'KXNFLSPREAD-JAC3',
        outcome: 'yes',
        bet: 'Jaguars -3',
        tie: { ticker: 'KXNFLSPREAD-JAC2', outcome: 'yes' },
      },
    ],
    stakeBack: '0.523834468308',
  });
  assert.equal(trade(wholeLine).success, true);

  // Ordinary single bet with `bet` recorded on trade shares instrumentKey with plain Kalshi trade
  const ordinary = {
    id: 'kalshi:KXNFLSPREAD-JAC7:yes',
    label: 'KXNFLSPREAD-JAC7',
    kind: 'prediction' as const,
    multiplier: '1',
    currency: 'USD' as const,
    provider: 'kalshi' as const,
    providerId: 'KXNFLSPREAD-JAC7',
    outcome: 'yes' as const,
  };
  assert.equal(trade(ordinary, { bet: 'Jaguars -6.5' }).success, true);
  assert.equal(instrumentKey(ordinary), instrumentKey({ ...ordinary, label: 'Other' }));

  // Reject single leg without tie or stakeBack
  assert.equal(
    trade({
      id: legInstrumentId([legA]),
      label: 'Bad single',
      kind: 'prediction',
      multiplier: '1',
      currency: 'USD',
      provider: 'kalshi',
      providerId: legProviderId([legA]),
      legs: [legA],
    }).success,
    false,
  );
  // Reject parlay with stakeBack
  assert.equal(trade({ ...parlay1, stakeBack: '0.5' }).success, false);
  // Reject parlay with outcome set
  assert.equal(trade({ ...parlay1, outcome: 'yes' }).success, false);
  // Reject >20 legs
  const tooMany = Array.from({ length: 21 }, (_, i) => ({
    ticker: `KX-${i}`,
    outcome: 'yes' as const,
  }));
  assert.equal(trade(buildLegInstrument({ legs: tooMany })).success, false);
  // Reject duplicate leg tickers
  assert.equal(
    trade(
      buildLegInstrument({
        legs: [
          { ticker: 'KX-A', outcome: 'yes' },
          { ticker: 'KX-A', outcome: 'no' },
        ],
      }),
    ).success,
    false,
  );
  // Reject tie matching main ticker or opposite outcome
  assert.equal(
    trade(
      buildLegInstrument({
        legs: [{ ticker: 'KX-A', outcome: 'yes', tie: { ticker: 'KX-A', outcome: 'yes' } }],
        stakeBack: '0.5',
      }),
    ).success,
    false,
  );
  assert.equal(
    trade(
      buildLegInstrument({
        legs: [{ ticker: 'KX-A', outcome: 'yes', tie: { ticker: 'KX-B', outcome: 'no' } }],
        stakeBack: '0.5',
      }),
    ).success,
    false,
  );
  // Reject tampered ID
  assert.equal(trade({ ...parlay1, id: 'kalshi:legs:deadbeefdeadbeef' }).success, false);
});

test('Whole-number line tie pricing and settlement: -3, +3, and Under 44 (live, win, tie, loss)', async () => {
  const stakeBack = '0.523834468308';
  const cases: {
    name: string;
    main: { ticker: string; outcome: 'yes' | 'no' };
    tie: { ticker: string; outcome: 'yes' | 'no' };
    liveMainBid: Record<string, string>;
    liveTieBid: Record<string, string>;
    winResult: { main: string; tie: string };
    tieResult: { main: string; tie: string };
    lossResult: { main: string; tie: string };
  }[] = [
    {
      name: 'Bet -3 (main over 3.5 YES, tie over 2.5 YES)',
      main: { ticker: 'JAC3', outcome: 'yes' },
      tie: { ticker: 'JAC2', outcome: 'yes' },
      liveMainBid: { yes_bid_dollars: '0.4000' },
      liveTieBid: { yes_bid_dollars: '0.5500' },
      winResult: { main: 'yes', tie: 'yes' },
      tieResult: { main: 'no', tie: 'yes' },
      lossResult: { main: 'no', tie: 'no' },
    },
    {
      name: 'Bet +3 (main over 2.5 NO, tie over 3.5 NO)',
      main: { ticker: 'JAC2', outcome: 'no' },
      tie: { ticker: 'JAC3', outcome: 'no' },
      liveMainBid: { no_bid_dollars: '0.4000' },
      liveTieBid: { no_bid_dollars: '0.5500' },
      winResult: { main: 'no', tie: 'no' },
      tieResult: { main: 'yes', tie: 'no' },
      lossResult: { main: 'yes', tie: 'yes' },
    },
    {
      name: 'Under 44 (main over 43.5 NO, tie over 44.5 NO)',
      main: { ticker: 'TOT43', outcome: 'no' },
      tie: { ticker: 'TOT44', outcome: 'no' },
      liveMainBid: { no_bid_dollars: '0.4000' },
      liveTieBid: { no_bid_dollars: '0.5500' },
      winResult: { main: 'no', tie: 'no' },
      tieResult: { main: 'yes', tie: 'no' },
      lossResult: { main: 'yes', tie: 'yes' },
    },
  ];

  for (const c of cases) {
    const inst = buildLegInstrument({
      legs: [{ ...c.main, bet: c.name, tie: c.tie }],
      stakeBack,
    });
    let state: Record<string, any> = {
      [c.main.ticker]: { status: 'active', result: '', ...c.liveMainBid },
      [c.tie.ticker]: { status: 'active', result: '', ...c.liveTieBid },
    };
    const req = (async (url: any) =>
      Response.json({
        market: state[decodeURIComponent(String(url).split('/').pop()!)],
      })) as typeof fetch;

    // Live: 0.40 + 0.523834468308 * (0.55 - 0.40) = 0.478575... -> 0.4786
    assert.deepEqual(await kalshiQuote(inst, req), {
      price: '0.4786',
      source: 'Kalshi line legs (bid)',
    });

    // Orderbook noise where p(tie) < p(main) clamps max(0, ...) to 0 -> p(main)
    state = {
      [c.main.ticker]: {
        status: 'active',
        result: '',
        yes_bid_dollars: '0.6000',
        no_bid_dollars: '0.6000',
      },
      [c.tie.ticker]: {
        status: 'active',
        result: '',
        yes_bid_dollars: '0.5500',
        no_bid_dollars: '0.5500',
      },
    };
    assert.equal((await kalshiQuote(inst, req)).price, '0.6000');

    // Win
    state = {
      [c.main.ticker]: { status: 'finalized', result: c.winResult.main },
      [c.tie.ticker]: { status: 'finalized', result: c.winResult.tie },
    };
    const winQ = await kalshiQuote(inst, req);
    assert.deepEqual(winQ, { price: '1', source: 'Kalshi settlement' });

    // Tie -> stakeBack -> restores exact $50 stake in ledger
    state = {
      [c.main.ticker]: { status: 'finalized', result: c.tieResult.main },
      [c.tie.ticker]: { status: 'finalized', result: c.tieResult.tie },
    };
    const tieQ = await kalshiQuote(inst, req);
    assert.deepEqual(tieQ, { price: stakeBack, source: 'Kalshi settlement' });
    const tradeEv = ev({
      type: 'trade',
      instrument: inst,
      quantity: '95.45',
      price: stakeBack,
      fee: '0',
      platform: 'DraftKings',
      executedAt: '2026-10-01T18:00:00Z',
      note: '',
    });
    const settledTie = calculate([start, tradeEv], terms, {
      [inst.id]: { ...tieQ, asOf: '2026-10-02T00:00:00Z', quality: 'market' },
    });
    assert.equal(settledTie.holdings.length, 0);
    assert.equal(new Decimal(settledTie.cash).toFixed(2), '100.00');
    assert.equal(new Decimal(settledTie.profit!).toFixed(2), '0.00');

    // Loss
    state = {
      [c.main.ticker]: { status: 'finalized', result: c.lossResult.main },
      [c.tie.ticker]: { status: 'finalized', result: c.lossResult.tie },
    };
    const lossQ = await kalshiQuote(inst, req);
    assert.deepEqual(lossQ, { price: '0', source: 'Kalshi settlement' });
    const settledLoss = calculate([start, tradeEv], terms, {
      [inst.id]: { ...lossQ, asOf: '2026-10-02T00:00:00Z', quality: 'market' },
    });
    assert.equal(new Decimal(settledLoss.cash).toFixed(2), '50.00');
  }
});

test('Parlay pricing: live product, immediate loss settlement, all win, tie/fair-value admin hold, feed errors', async () => {
  const parlay = buildLegInstrument({
    legs: [
      {
        ticker: 'LEG1',
        outcome: 'yes',
        bet: 'Jaguars -3',
        tie: { ticker: 'LEG1-TIE', outcome: 'yes' },
      },
      { ticker: 'LEG2', outcome: 'no', bet: 'Under 44.5' },
    ],
  });
  let markets: Record<string, any> = {
    LEG1: { status: 'active', result: '', yes_bid_dollars: '0.6000' },
    'LEG1-TIE': { status: 'active', result: '', yes_bid_dollars: '0.7000' },
    LEG2: { status: 'active', result: '', no_bid_dollars: '0.5000' },
  };
  const req = (async (url: any) => {
    const id = decodeURIComponent(String(url).split('/').pop()!);
    if (!markets[id]) return new Response('err', { status: 500 });
    return Response.json({ market: markets[id] });
  }) as typeof fetch;

  // Live product: 0.60 * 0.50 = 0.3000
  assert.deepEqual(await kalshiQuote(parlay, req), {
    price: '0.3000',
    source: 'Kalshi parlay legs (bid)',
  });

  // Leg 1 wins, Leg 2 still live -> 1 * 0.50 = 0.5000
  markets.LEG1 = { status: 'finalized', result: 'yes' };
  assert.deepEqual(await kalshiQuote(parlay, req), {
    price: '0.5000',
    source: 'Kalshi parlay legs (bid)',
  });

  // Leg 2 finally loses -> settles to 0 at once even if Leg 1 is still active
  markets.LEG1 = { status: 'active', result: '', yes_bid_dollars: '0.6000' };
  markets.LEG2 = { status: 'finalized', result: 'yes' }; // outcome is 'no', so lost
  assert.deepEqual(await kalshiQuote(parlay, req), {
    price: '0',
    source: 'Kalshi settlement',
  });

  // All legs finally win -> settles to 1
  markets.LEG1 = { status: 'finalized', result: 'yes' };
  markets.LEG2 = { status: 'finalized', result: 'no' };
  assert.deepEqual(await kalshiQuote(parlay, req), {
    price: '1',
    source: 'Kalshi settlement',
  });

  // Tied leg (main lost, tie won) while Leg 2 won -> needs admin, NEVER reads as 0 or triggers rebuy
  markets.LEG1 = { status: 'finalized', result: 'no' };
  markets['LEG1-TIE'] = { status: 'finalized', result: 'yes' };
  markets.LEG2 = { status: 'finalized', result: 'no' };
  await assert.rejects(kalshiQuote(parlay, req), /needs admin review/);

  // Fair-value leg (between 0 and 1) -> needs admin, NEVER reads as 0 or triggers rebuy
  markets.LEG1 = { status: 'finalized', result: 'yes' };
  markets.LEG2 = { status: 'finalized', result: 'scalar', settlement_value_dollars: '0.5000' };
  await assert.rejects(kalshiQuote(parlay, req), /fair value; needs admin review/);

  // Missing/closed/HTTP error leg -> throws, never becomes 0
  markets.LEG2 = { status: 'closed', result: '', no_bid_dollars: '0.0000' };
  await assert.rejects(kalshiQuote(parlay, req), /awaiting result/);
  markets.LEG2 = { status: 'active', result: '' }; // missing bid
  await assert.rejects(kalshiQuote(parlay, req), /no valid bid/);
  delete markets.LEG2; // HTTP 500
  await assert.rejects(kalshiQuote(parlay, req), /HTTP 500/);

  // Ledger check: unpriced parlay (after throw) leaves rebuyRequired null (never triggers a false rebuy)
  const bigBet = ev({
    type: 'trade',
    instrument: parlay,
    quantity: '300',
    price: '0.3',
    fee: '0',
    platform: 'DraftKings',
    executedAt: '2026-10-01T18:00:00Z',
    note: '',
  });
  const unpriced = calculate([start, bigBet], terms, {});
  assert.equal(unpriced.equity, null);
  assert.equal(unpriced.rebuyRequired, null);

  // openPriceGroups includes open parlays and drops settled ones
  assert.equal(openPriceGroups([start, bigBet], terms, {}).length, 1);
  assert.equal(
    openPriceGroups([start, bigBet], terms, {
      [parlay.id]: {
        price: '0',
        asOf: '2026-10-02T00:00:00Z',
        source: 'Kalshi settlement',
        quality: 'market',
      },
    }).length,
    0,
  );
});

test('Win chances share leg draws across players and couple whole-number tie lines', async () => {
  // Player A holds M1 YES (chance 0.6); Player B holds Parlay [M1 YES, M2 YES] (M2 chance 0.5).
  // Outcomes:
  // - M1=F (0.4): A=0, B=0 -> tie (0.2 each)
  // - M1=T, M2=F (0.3): A=10, B=0 -> A wins (0.3)
  // - M1=T, M2=T (0.3): A=10, B=25 -> B wins (0.3)
  // Total: A=0.5, B=0.5 (if M1 were drawn independently, A and B would NOT be 0.5/0.5!)
  const cSingle: Contract = {
    endsAt: Date.parse('2026-12-30T03:00:00Z'),
    legs: [{ market: 'M1', event: 'E1', side: 'yes', chance: 0.6 }],
    paid: null,
  };
  const cParlay: Contract = {
    endsAt: Date.parse('2026-12-30T03:00:00Z'),
    legs: [
      { market: 'M1', event: 'E1', side: 'yes', chance: 0.6 },
      { market: 'M2', event: 'E2', side: 'yes', chance: 0.5 },
    ],
    paid: null,
  };
  const shared = winChances([
    { id: 'A', settledProfit: 0, bets: [{ quantity: 10, no: false, contract: cSingle }] },
    { id: 'B', settledProfit: 0, bets: [{ quantity: 25, no: false, contract: cParlay }] },
  ]);
  near(shared.get('A'), 0.5);
  near(shared.get('B'), 0.5);

  // Opposite sides of whole-number line -3 / +3 share coupled draws of (JAC2, JAC3):
  // JAC2 yesChance = 0.55, JAC3 yesChance = 0.40 -> states:
  // - both false (0.45): +3 wins (100), -3 loses (0) -> B wins
  // - JAC2 true, JAC3 false (0.15): BOTH tie (50 each) -> tie (0.075 each)
  // - both true (0.40): -3 wins (100), +3 loses (0) -> A wins
  const cMinus3: Contract = {
    endsAt: Date.parse('2026-12-30T03:00:00Z'),
    legs: [
      {
        market: 'JAC3',
        event: 'SPREAD',
        side: 'yes',
        chance: 0.4,
        tie: { market: 'JAC2', event: 'SPREAD', side: 'yes', chance: 0.55 },
      },
    ],
    paid: null,
    stakeBack: 0.5,
  };
  const cPlus3: Contract = {
    endsAt: Date.parse('2026-12-30T03:00:00Z'),
    legs: [
      {
        market: 'JAC2',
        event: 'SPREAD',
        side: 'no',
        chance: 0.55,
        tie: { market: 'JAC3', event: 'SPREAD', side: 'no', chance: 0.4 },
      },
    ],
    paid: null,
    stakeBack: 0.5,
  };
  const coupled = winChances([
    { id: 'minus3', settledProfit: 0, bets: [{ quantity: 100, no: false, contract: cMinus3 }] },
    { id: 'plus3', settledProfit: 0, bets: [{ quantity: 100, no: false, contract: cPlus3 }] },
  ]);
  near(coupled.get('minus3'), 0.475);
  near(coupled.get('plus3'), 0.525);

  // loadInstrumentContract + refreshContracts + publicChances for a leg-based parlay
  const parlayInst = buildLegInstrument({
    legs: [
      { ticker: 'PL1', outcome: 'yes', bet: 'Leg One' },
      { ticker: 'PL2', outcome: 'no', bet: 'Leg Two' },
    ],
  });
  const mkts: Record<string, any> = {
    PL1: {
      ticker: 'PL1',
      event_ticker: 'EV1',
      expected_expiration_time: '2026-12-30T02:00:00Z',
      yes_bid_dollars: '0.5000',
      yes_ask_dollars: '0.5000',
    },
    PL2: {
      ticker: 'PL2',
      event_ticker: 'EV2',
      expected_expiration_time: '2026-12-30T04:00:00Z',
      yes_bid_dollars: '0.2000',
      yes_ask_dollars: '0.2000',
    },
  };
  const kalshi = (async (url: any) => {
    const [kind, id] = String(url).split('/').slice(-2);
    return kind === 'events'
      ? Response.json({ event: { mutually_exclusive: false } })
      : Response.json({ market: mkts[id] });
  }) as typeof fetch;
  const loaded = await loadInstrumentContract(parlayInst, kalshi);
  assert.equal(loaded.endsAt, Date.parse('2026-12-30T04:00:00Z'));
  const schedule = { end: '2026-12-29T18:00:00Z', resultsUntil: '2026-12-30T06:00:00Z' };
  assert.equal(countsAtResult(loaded, schedule), true);
  const portfolios = [
    { id: 'flat', profit: '30', holdings: [] },
    {
      id: 'parlay',
      profit: '0',
      holdings: [{ instrument: parlayInst, quantity: '100', value: '40' }],
    },
  ];
  await refreshContracts(portfolios, kalshi, Date.now() + 120000);
  const pub = publicChances(portfolios, schedule, Date.parse(schedule.end) + 60000);
  assert.ok(pub);
  near(pub.players.find((p) => p.id === 'parlay')?.chance, 0.4);
  near(pub.players.find((p) => p.id === 'flat')?.chance, 0.6);
});

test('Bet names resolve leg tickers without requesting synthetic LEGS-* IDs', async () => {
  const urls: string[] = [];
  const req = (async (url: any) => {
    const path = String(url).split('/v2/')[1];
    urls.push(path);
    if (path === 'markets/LN-A')
      return Response.json({ market: { title: 'Jaguars win', event_ticker: 'G1' } });
    if (path === 'markets/LN-B')
      return Response.json({ market: { title: 'Over 44.5 points', event_ticker: 'G2' } });
    if (path.startsWith('events/')) return Response.json({ event: { title: 'Game' } });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const unnamed = buildLegInstrument({
    legs: [
      { ticker: 'LN-A', outcome: 'yes' },
      { ticker: 'LN-B', outcome: 'no' },
    ],
    label: 'LEGS-placeholder',
  });
  const named = buildLegInstrument({
    legs: [
      { ticker: 'LN-A', outcome: 'yes', bet: 'Jaguars ML' },
      { ticker: 'LN-B', outcome: 'no', bet: 'Under 44.5' },
    ],
  });
  const list = [
    ev({
      type: 'trade',
      instrument: unnamed,
      quantity: '10',
      price: '0.25',
      fee: '0',
      platform: 'Kalshi',
      executedAt: '2026-10-01T18:00:00Z',
      note: '',
    }),
    ev({
      type: 'trade',
      instrument: named,
      quantity: '10',
      price: '0.25',
      fee: '0',
      platform: 'DraftKings',
      executedAt: '2026-10-01T18:00:00Z',
      note: '',
    }),
  ];
  await loadBetNames(list, req);
  assert.ok(urls.every((u) => !u.includes('LEGS-')));
  const labeled = withBetNames(list);
  assert.equal(
    (labeled[0].data as any).instrument.label,
    'Parlay: Jaguars win + NOT Over 44.5 points',
  );
  assert.equal(betLabel(named), 'Parlay: Jaguars ML + Under 44.5');
});

test('Server-side leg publish validation checks existence, open status, tie contract rules and stakeBack', async () => {
  const markets: Record<string, any> = {
    'SP-JAC3': {
      ticker: 'SP-JAC3',
      event_ticker: 'SP-EV',
      status: 'active',
      result: '',
      floor_strike: 3.5,
      custom_strike: { team: 'JAC' },
    },
    'SP-JAC2': {
      ticker: 'SP-JAC2',
      event_ticker: 'SP-EV',
      status: 'active',
      result: '',
      floor_strike: 2.5,
      custom_strike: { team: 'JAC' },
    },
    'SP-WAS2': {
      ticker: 'SP-WAS2',
      event_ticker: 'SP-EV',
      status: 'active',
      result: '',
      floor_strike: 2.5,
      custom_strike: { team: 'WAS' },
    },
    'SP-JAC1': {
      ticker: 'SP-JAC1',
      event_ticker: 'SP-EV',
      status: 'active',
      result: '',
      floor_strike: 1.5,
      custom_strike: { team: 'JAC' },
    },
    'ML-JAC': {
      ticker: 'ML-JAC',
      event_ticker: 'ML-EV',
      status: 'active',
      result: '',
    },
    'DONE-1': {
      ticker: 'DONE-1',
      event_ticker: 'DONE-EV',
      status: 'finalized',
      result: 'yes',
    },
  };
  const req = (async (url: any) => {
    const id = decodeURIComponent(String(url).split('/').pop()!);
    return markets[id]
      ? Response.json({ market: markets[id] })
      : new Response('{}', { status: 404 });
  }) as typeof fetch;

  // Valid whole-number -3 and +3 and parlay
  await validateKalshiLegs(
    [{ ticker: 'SP-JAC3', outcome: 'yes', tie: { ticker: 'SP-JAC2', outcome: 'yes' } }],
    req,
  );
  await validateKalshiLegs(
    [{ ticker: 'SP-JAC2', outcome: 'no', tie: { ticker: 'SP-JAC3', outcome: 'no' } }],
    req,
  );
  await validateKalshiLegs(
    [
      { ticker: 'SP-JAC3', outcome: 'yes' },
      { ticker: 'ML-JAC', outcome: 'yes' },
    ],
    req,
  );

  // Missing ticker
  await assert.rejects(
    validateKalshiLegs(
      [
        { ticker: 'MISSING', outcome: 'yes' },
        { ticker: 'ML-JAC', outcome: 'yes' },
      ],
      req,
    ),
    /not found/,
  );
  // Decided leg
  await assert.rejects(
    validateKalshiLegs(
      [
        { ticker: 'DONE-1', outcome: 'yes' },
        { ticker: 'ML-JAC', outcome: 'yes' },
      ],
      req,
    ),
    /already closed or decided/,
  );
  // Tie wrong team (custom_strike mismatch)
  await assert.rejects(
    validateKalshiLegs(
      [{ ticker: 'SP-JAC3', outcome: 'yes', tie: { ticker: 'SP-WAS2', outcome: 'yes' } }],
      req,
    ),
    /same team or player/,
  );
  // Tie wrong step (diff = 2, not 1)
  await assert.rejects(
    validateKalshiLegs(
      [{ ticker: 'SP-JAC3', outcome: 'yes', tie: { ticker: 'SP-JAC1', outcome: 'yes' } }],
      req,
    ),
    /one point beside/,
  );
  // Tie wrong direction
  await assert.rejects(
    validateKalshiLegs(
      [{ ticker: 'SP-JAC2', outcome: 'yes', tie: { ticker: 'SP-JAC3', outcome: 'yes' } }],
      req,
    ),
    /one point beside/,
  );
  // Tie on non-threshold market
  await assert.rejects(
    validateKalshiLegs(
      [{ ticker: 'ML-JAC', outcome: 'yes', tie: { ticker: 'SP-JAC2', outcome: 'yes' } }],
      req,
    ),
    /same Kalshi event/,
  );

  // checkTrade verifies stakeBack matches price on buy, and allows closing a held position
  const wholeInst = buildLegInstrument({
    legs: [{ ticker: 'SP-JAC3', outcome: 'yes', tie: { ticker: 'SP-JAC2', outcome: 'yes' } }],
    stakeBack: '0.52',
  });
  await assert.rejects(
    checkTrade(
      {
        type: 'trade',
        instrument: wholeInst,
        quantity: '100',
        price: '0.45',
        fee: '0',
        platform: 'DraftKings',
        executedAt: '2026-10-15T12:00:00Z',
        note: '',
      },
      { kalshiRequest: req },
    ),
    /stakeBack must match/,
  );
  await checkTrade(
    {
      type: 'trade',
      instrument: wholeInst,
      quantity: '100',
      price: '0.52',
      fee: '0',
      platform: 'DraftKings',
      executedAt: '2026-10-15T12:00:00Z',
      note: '',
    },
    { kalshiRequest: req },
  );
  // Selling a held position with a decided leg passes when knownInstrument is true
  const doneParlay = buildLegInstrument({
    legs: [
      { ticker: 'DONE-1', outcome: 'yes' },
      { ticker: 'ML-JAC', outcome: 'yes' },
    ],
  });
  await checkTrade(
    {
      type: 'trade',
      instrument: doneParlay,
      quantity: '-50',
      price: '0.7',
      fee: '0',
      platform: 'DraftKings',
      executedAt: '2026-10-15T12:00:00Z',
      note: '',
    },
    { knownInstrument: true, kalshiRequest: req },
  );
});

test('Public trade and positionBook expose bet and legs without leaking private fields', () => {
  const inst = buildLegInstrument({
    legs: [
      { ticker: 'A', outcome: 'yes', bet: 'Jaguars -3', tie: { ticker: 'B', outcome: 'yes' } },
      { ticker: 'C', outcome: 'no', bet: 'Under 44.5' },
    ],
  });
  const pub = publicTrade({
    id: 't1',
    user_id: 'secret-user',
    published_at: '2026-10-01T00:00:00Z',
    voided_at: null,
    data: {
      type: 'trade',
      instrument: inst,
      quantity: '100',
      price: '0.25',
      fee: '0',
      platform: 'DraftKings',
      bet: '2-leg parlay',
      executedAt: '2026-10-01T00:00:00Z',
      note: 'PRIVATE',
    },
  });
  assert.equal(pub.bet, '2-leg parlay');
  assert.equal(pub.instrument.legs?.length, 2);
  assert.doesNotMatch(JSON.stringify(pub), /PRIVATE|secret-user/);

  const ordinary: Instrument = {
    id: 'kalshi:JAC7:yes',
    label: 'Jaguars win by over 7.5 points',
    kind: 'prediction',
    multiplier: '1',
    currency: 'USD',
    provider: 'kalshi',
    providerId: 'JAC7',
    outcome: 'yes',
  };
  const buy = ev({
    type: 'trade',
    instrument: ordinary,
    quantity: '95.45',
    price: '0.523834468308',
    fee: '0',
    platform: 'DraftKings',
    bet: 'Jaguars -6.5',
    executedAt: '2026-10-01T18:00:00Z',
    note: '',
  });
  const quotes: Record<string, Quote> = {
    'kalshi:JAC7:yes': {
      price: '0.6',
      asOf: '2026-10-01T19:00:00Z',
      source: 'Kalshi outcome bid',
      quality: 'market',
    },
  };
  const positions = positionBook([start, buy], quotes);
  assert.deepEqual(positions[0].bets, ['Jaguars -6.5']);
  const book = tradeBook([start, buy], quotes);
  assert.equal(book.values[buy.id].status, 'open');
});
