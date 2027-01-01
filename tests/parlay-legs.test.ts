import assert from 'node:assert/strict';
import test from 'node:test';
import Decimal from 'decimal.js';
import { canonicalLegs, type KalshiLeg } from '../shared/instruments.ts';
import { americanOddsPayout, betToContracts } from '../shared/trade-entry.ts';
import { betLabel, loadBetNames, withBetNames } from '../server/bet-names.ts';
import { checkTrade } from '../server/entries.ts';
import { validateKalshiLegs } from '../server/kalshi.ts';
import {
  buildLegInstrument,
  calculate,
  eventSchema,
  instrumentKey,
  legInstrumentId,
  legProviderId,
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
  marketChance,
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
  assert.equal(americanOddsPayout('50', '-110').toFixed(2), '95.45');
  const neg = betToContracts({ stake: '50', odds: '-110' });
  assert.equal(neg.quantity, '95.45');
  assert.equal(neg.payout, '95.45');
  assert.equal(new Decimal(neg.quantity).mul(neg.price).toFixed(2), '50.00');

  assert.equal(americanOddsPayout('40', '+150').toFixed(2), '100.00');
  const pos = betToContracts({ stake: '40', odds: '+150' });
  assert.equal(pos.quantity, '100');
  assert.equal(pos.price, '0.4');
  assert.equal(new Decimal(pos.quantity).mul(pos.price).toFixed(2), '40.00');

  assert.equal(betToContracts({ stake: '25', odds: '+100' }).price, '0.5');
  assert.equal(betToContracts({ stake: '25', odds: '-100' }).price, '0.5');

  const explicit = betToContracts({ stake: '30', payout: '77.50', odds: '+150' });
  assert.equal(explicit.quantity, '77.5');
  assert.equal(new Decimal(explicit.quantity).mul(explicit.price).toFixed(2), '30.00');

  for (const bad of ['0', '50', '-99', '99.5', 'abc'])
    assert.throws(() => americanOddsPayout('50', bad), bad);
  assert.throws(() => betToContracts({ stake: '0', odds: '-110' }));
  assert.throws(() => betToContracts({ stake: '50', payout: '40' }));
  assert.throws(() => betToContracts({ stake: '50' }));
});

test('Leg-based instrument schema derives IDs server-side, reserves prefixes, and preserves old events', () => {
  const legA: KalshiLeg = { ticker: 'KXAAGAME', outcome: 'yes', bet: 'Team A wins' };
  const legB: KalshiLeg = { ticker: 'KXNBAGAME', outcome: 'no', bet: 'Under 44.5' };
  // Minor b: ASCII ordering puts KXAAGAME before KXNBAGAME regardless of locale.
  assert.equal(canonicalLegs([legB, legA])[0][0], 'KXAAGAME');

  const parlay1 = buildLegInstrument({ legs: [legA, legB] });
  const parlay2 = buildLegInstrument({
    legs: [
      { ticker: 'KXNBAGAME', outcome: 'no', bet: 'Different wording B' },
      { ticker: 'KXAAGAME', outcome: 'yes', bet: 'Different wording A' },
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

  // Minor d: browser can omit id and providerId for leg instruments; server derives both.
  const withoutIds = trade({
    label: 'Parlay: Team A + Under 44.5',
    kind: 'prediction',
    provider: 'kalshi',
    legs: [legA, legB],
  });
  assert.equal(withoutIds.success, true);
  if (withoutIds.success && withoutIds.data.type === 'trade') {
    assert.equal(withoutIds.data.instrument.id, parlay1.id);
    assert.equal(withoutIds.data.instrument.providerId, parlay1.providerId);
  }

  // Minor c: plain trades cannot claim reserved kalshi:legs: or LEGS- prefixes.
  assert.equal(
    trade({
      id: 'kalshi:legs:0123456789abcdef',
      label: 'Spoofed',
      kind: 'prediction',
      provider: 'kalshi',
      providerId: 'KX-REAL',
      outcome: 'yes',
    }).success,
    false,
  );
  assert.equal(
    trade({
      id: 'kalshi:LEGS-0123456789abcdef:yes',
      label: 'Spoofed',
      kind: 'prediction',
      provider: 'kalshi',
      providerId: 'LEGS-0123456789abcdef',
      outcome: 'yes',
    }).success,
    false,
  );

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

  // Ordinary single bet with `bet` shares instrumentKey with plain Kalshi trade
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
  // Reject parlay with stakeBack or outcome, >20 legs, duplicate tickers, bad tie, tampered ID
  assert.equal(trade({ ...parlay1, stakeBack: '0.5' }).success, false);
  assert.equal(trade({ ...parlay1, outcome: 'yes' }).success, false);
  const tooMany = Array.from({ length: 21 }, (_, i) => ({
    ticker: `KX-${i}`,
    outcome: 'yes' as const,
  }));
  assert.equal(trade(buildLegInstrument({ legs: tooMany })).success, false);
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
  assert.equal(trade({ ...parlay1, id: 'kalshi:legs:deadbeefdeadbeef' }).success, false);
});

test('Whole-number line tie pricing and settlement: -3, +3, and Under 44 (live, win, tie, loss, open tie guard)', async () => {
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

    // Live keeps up to 12 decimals: 0.40 + 0.523834468308 * 0.15 = 0.478575170246
    assert.deepEqual(await kalshiQuote(inst, req), {
      price: '0.478575170246',
      source: 'Kalshi line legs (bid)',
    });

    // Finding 1: once main is lost (determined or finalized), an active tie with bid 0 MUST THROW, never price at 0!
    for (const status of ['determined', 'finalized']) {
      state = {
        [c.main.ticker]: { status, result: c.tieResult.main },
        [c.tie.ticker]: {
          status: 'active',
          result: '',
          yes_bid_dollars: '0.0000',
          no_bid_dollars: '0.0000',
        },
      };
      await assert.rejects(kalshiQuote(inst, req), /tie contract still open/);
    }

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
    assert.equal((await kalshiQuote(inst, req)).price, '0.6');

    // Win
    state = {
      [c.main.ticker]: { status: 'finalized', result: c.winResult.main },
      [c.tie.ticker]: { status: 'finalized', result: c.winResult.tie },
    };
    assert.deepEqual(await kalshiQuote(inst, req), { price: '1', source: 'Kalshi settlement' });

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

test('Parlay pricing: 12-decimal precision for long parlays, loss/win/tie/fair-value, feed errors', async () => {
  // Finding 2: 16-leg and 20-leg parlays at 0.50 stay accurate to 12 decimals (never round to 0.0000!)
  const legs16 = Array.from({ length: 16 }, (_, i) => ({
    ticker: `L16-${i}`,
    outcome: 'yes' as const,
  }));
  const parlay16 = buildLegInstrument({ legs: legs16 });
  const reqHalf = (async () =>
    Response.json({
      market: { status: 'active', result: '', yes_bid_dollars: '0.5000' },
    })) as typeof fetch;
  const q16 = await kalshiQuote(parlay16, reqHalf);
  assert.equal(q16.price, new Decimal('0.5').pow(16).toDecimalPlaces(12).toFixed());
  assert.equal(new Decimal(q16.price).mul('50005').toFixed(2), '0.76');
  const legs20 = Array.from({ length: 20 }, (_, i) => ({
    ticker: `L20-${i}`,
    outcome: 'yes' as const,
  }));
  const q20 = await kalshiQuote(buildLegInstrument({ legs: legs20 }), reqHalf);
  assert.match(q20.price, /^0\.000000953674$/);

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

  assert.deepEqual(await kalshiQuote(parlay, req), {
    price: '0.3',
    source: 'Kalshi parlay legs (bid)',
  });

  markets.LEG1 = { status: 'finalized', result: 'yes' };
  assert.deepEqual(await kalshiQuote(parlay, req), {
    price: '0.5',
    source: 'Kalshi parlay legs (bid)',
  });

  // Leg 2 finally loses -> settles to 0 at once even while Leg 1 is active
  markets.LEG1 = { status: 'active', result: '', yes_bid_dollars: '0.6000' };
  markets.LEG2 = { status: 'finalized', result: 'yes' };
  assert.deepEqual(await kalshiQuote(parlay, req), { price: '0', source: 'Kalshi settlement' });

  // All legs finally win -> settles to 1
  markets.LEG1 = { status: 'finalized', result: 'yes' };
  markets.LEG2 = { status: 'finalized', result: 'no' };
  assert.deepEqual(await kalshiQuote(parlay, req), { price: '1', source: 'Kalshi settlement' });

  // Tied leg while Leg 2 won -> needs admin
  markets.LEG1 = { status: 'finalized', result: 'no' };
  markets['LEG1-TIE'] = { status: 'finalized', result: 'yes' };
  markets.LEG2 = { status: 'finalized', result: 'no' };
  await assert.rejects(kalshiQuote(parlay, req), /needs admin review/);

  // Fair-value leg -> needs admin
  markets.LEG1 = { status: 'finalized', result: 'yes' };
  markets.LEG2 = { status: 'finalized', result: 'scalar', settlement_value_dollars: '0.5000' };
  await assert.rejects(kalshiQuote(parlay, req), /fair value; needs admin review/);

  // Closed/missing/HTTP error -> throws, never becomes 0
  markets.LEG2 = { status: 'closed', result: '', no_bid_dollars: '0.0000' };
  await assert.rejects(kalshiQuote(parlay, req), /awaiting result/);
  markets.LEG2 = { status: 'active', result: '' };
  await assert.rejects(kalshiQuote(parlay, req), /no valid bid/);
  delete markets.LEG2;
  await assert.rejects(kalshiQuote(parlay, req), /HTTP 500/);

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

test('Win chances share legs, couple tie lines by containment, and preserve admin marks on tied/fair parlays', async () => {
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

  // Opposite sides of whole-number line -3 / +3 share coupled draws of (JAC2, JAC3)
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

  // Minor a: crossed mids (over 3.5 at 0.43, over 2.5 at 0.42) order by line containment,
  // never emitting the impossible state where over 3.5 wins while over 2.5 loses!
  const crossedMinus3: Contract = {
    endsAt: Date.parse('2026-12-30T03:00:00Z'),
    legs: [
      {
        market: 'O35',
        event: 'SP',
        side: 'yes',
        chance: 0.43,
        tie: { market: 'O25', event: 'SP', side: 'yes', chance: 0.42 },
      },
    ],
    paid: null,
    stakeBack: 0.5,
  };
  const crossedO25Only: Contract = {
    endsAt: Date.parse('2026-12-30T03:00:00Z'),
    legs: [{ market: 'O25', event: 'SP', side: 'yes', chance: 0.42 }],
    paid: null,
  };
  // If O35=T, O25=F were emitted, minus3 (qty 10) would beat o25Only (qty 11). Under containment, O35=>O25 always.
  const crossedWon = winChances([
    { id: 'm3', settledProfit: 0, bets: [{ quantity: 10, no: false, contract: crossedMinus3 }] },
    { id: 'o25', settledProfit: 0, bets: [{ quantity: 11, no: false, contract: crossedO25Only }] },
  ]);
  // In both-false (0.57) they tie (0.285 each); in both-true (0.43) o25 wins with 11 > 10.
  near(crossedWon.get('m3'), 0.285);
  near(crossedWon.get('o25'), 0.715);

  // Finding 9: tied parlay leg or fair-value parlay leg keeps its recorded/admin value instead of counting as 0 or random!
  assert.equal(
    marketChance({ status: 'finalized', result: '', settlement_value_dollars: '0.5000' }),
    0.5,
  );
  const tiedParlay = buildLegInstrument({
    legs: [
      { ticker: 'TL1', outcome: 'yes', tie: { ticker: 'TL1-T', outcome: 'yes' } },
      { ticker: 'TL2', outcome: 'yes' },
    ],
  });
  const fairParlay = buildLegInstrument({
    legs: [
      { ticker: 'FL1', outcome: 'yes' },
      { ticker: 'FL2', outcome: 'yes' },
    ],
  });
  const mkts: Record<string, any> = {
    TL1: {
      ticker: 'TL1',
      event_ticker: 'ET1',
      status: 'finalized',
      result: 'no',
      expected_expiration_time: '2026-12-30T02:00:00Z',
    },
    'TL1-T': {
      ticker: 'TL1-T',
      event_ticker: 'ET1',
      status: 'finalized',
      result: 'yes',
      expected_expiration_time: '2026-12-30T02:00:00Z',
    },
    TL2: {
      ticker: 'TL2',
      event_ticker: 'ET2',
      status: 'finalized',
      result: 'yes',
      expected_expiration_time: '2026-12-30T02:00:00Z',
    },
    FL1: {
      ticker: 'FL1',
      event_ticker: 'EF1',
      status: 'finalized',
      result: '',
      settlement_value_dollars: '0.5000',
      last_price_dollars: '0.8000',
      expected_expiration_time: '2026-12-30T02:00:00Z',
    },
    FL2: {
      ticker: 'FL2',
      event_ticker: 'EF2',
      status: 'finalized',
      result: 'yes',
      expected_expiration_time: '2026-12-30T02:00:00Z',
    },
  };
  const kalshi = (async (url: any) => {
    const [kind, id] = String(url).split('/').slice(-2);
    return kind === 'events'
      ? Response.json({ event: { mutually_exclusive: false } })
      : Response.json({ market: mkts[id] });
  }) as typeof fetch;

  const loadedTied = await loadInstrumentContract(tiedParlay, kalshi);
  assert.equal(loadedTied.needsAdmin, true);
  const loadedFair = await loadInstrumentContract(fairParlay, kalshi);
  assert.equal(loadedFair.needsAdmin, true);

  const schedule = { end: '2026-12-29T18:00:00Z', resultsUntil: '2026-12-30T06:00:00Z' };
  assert.equal(countsAtResult(loadedTied, schedule), true);

  // Admin marked the tied parlay so holder has profit +25 vs rival at +1: holder wins (chance 1, not 0!)
  const tiedPortfolios = [
    { id: 'rival', profit: '1', holdings: [] },
    {
      id: 'holder',
      profit: '25',
      holdings: [{ instrument: tiedParlay, quantity: '100', value: '50' }],
    },
    {
      id: 'fairHolder',
      profit: '10',
      holdings: [{ instrument: fairParlay, quantity: '100', value: '35' }],
    },
  ];
  await refreshContracts(tiedPortfolios, kalshi, Date.now() + 120000);
  const pub = publicChances(tiedPortfolios, schedule, Date.parse(schedule.end) + 60000);
  assert.ok(pub);
  assert.equal(pub.players.find((p) => p.id === 'holder')?.chance, 1);
  assert.equal(pub.players.find((p) => p.id === 'rival')?.chance, 0);
  assert.equal(pub.players.find((p) => p.id === 'fairHolder')?.chance, 0);
  assert.equal(pub.open.length, 0);
});

test('Bet names always disclose real contract names next to bet text and never let free labels hide contracts', async () => {
  const urls: string[] = [];
  const req = (async (url: any) => {
    const path = String(url).split('/v2/')[1];
    urls.push(path);
    if (path === 'markets/LN-A')
      return Response.json({
        market: { title: 'Jaguars win by over 7.5 points', event_ticker: 'G1' },
      });
    if (path === 'markets/LN-B')
      return Response.json({ market: { title: 'Over 44.5 points', event_ticker: 'G2' } });
    if (path === 'markets/LN-TIE')
      return Response.json({
        market: { title: 'Jaguars win by over 6.5 points', event_ticker: 'G1' },
      });
    if (path.startsWith('events/')) return Response.json({ event: { title: 'Game' } });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  // Finding 8: hand-crafted misleading label cannot hide actual legs
  const spoofed = buildLegInstrument({
    legs: [
      {
        ticker: 'LN-A',
        outcome: 'yes',
        bet: 'Jaguars -6.5',
        tie: { ticker: 'LN-TIE', outcome: 'yes' },
      },
      { ticker: 'LN-B', outcome: 'no', bet: 'Under 44.5' },
    ],
    label: 'Totally different bet',
  });
  const list = [
    ev({
      type: 'trade',
      instrument: spoofed,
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
  assert.ok(urls.includes('markets/LN-TIE'));
  const labeled = withBetNames(list);
  const displayLabel = (labeled[0].data as any).instrument.label;
  assert.doesNotMatch(displayLabel, /Totally different bet/);
  assert.equal(
    displayLabel,
    'Parlay: Bet: Jaguars -6.5 · follows: Jaguars win by over 7.5 points + Bet: Under 44.5 · follows: NO: Over 44.5 points',
  );
  assert.equal(betLabel(spoofed), displayLabel);
  assert.equal(
    (labeled[0].data as any).instrument.legs[0].follows,
    'Jaguars win by over 7.5 points',
  );
  assert.equal(
    (labeled[0].data as any).instrument.legs[0].tieFollows,
    'Jaguars win by over 6.5 points',
  );
  assert.equal((labeled[0].data as any).instrument.legs[1].follows, 'NO: Over 44.5 points');
});

test('Server-side leg publish validation rejects combos, bad ties, short opens, and stale stakeBack', async () => {
  const markets: Record<string, any> = {
    'SP-JAC3': {
      ticker: 'SP-JAC3',
      event_ticker: 'SP-EV',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 3.5,
      custom_strike: { team: 'JAC' },
    },
    'SP-JAC2': {
      ticker: 'SP-JAC2',
      event_ticker: 'SP-EV',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 2.5,
      custom_strike: { team: 'JAC' },
    },
    'SP-WAS2': {
      ticker: 'SP-WAS2',
      event_ticker: 'SP-EV',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 2.5,
      custom_strike: { team: 'WAS' },
    },
    'SP-JAC1': {
      ticker: 'SP-JAC1',
      event_ticker: 'SP-EV',
      status: 'active',
      result: '',
      strike_type: 'greater',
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
    // Finding 6: Kalshi combo markets
    'KXMVE-COMBO1': {
      ticker: 'KXMVE-COMBO1',
      event_ticker: 'KXMVE-EV',
      status: 'active',
      result: '',
      mve_selected_legs: [{ market_ticker: 'ML-JAC', side: 'yes' }],
    },
    // Finding 7: between market, non-.5 floors, missing event_ticker
    'TEMP-T47': {
      ticker: 'TEMP-T47',
      event_ticker: 'KXHIGHNY-27JAN02',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 47,
    },
    'TEMP-B46.5': {
      ticker: 'TEMP-B46.5',
      event_ticker: 'KXHIGHNY-27JAN02',
      status: 'active',
      result: '',
      strike_type: 'between',
      floor_strike: 46,
      cap_strike: 47,
    },
    'CPI-42': {
      ticker: 'CPI-42',
      event_ticker: 'KXCPIYOY-27',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 4.2,
    },
    'CPI-32': {
      ticker: 'CPI-32',
      event_ticker: 'KXCPIYOY-27',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 3.2,
    },
    'NOEV-35': {
      ticker: 'NOEV-35',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 3.5,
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

  // Finding 6: reject Kalshi combo as a leg
  await assert.rejects(
    validateKalshiLegs(
      [
        { ticker: 'KXMVE-COMBO1', outcome: 'yes' },
        { ticker: 'ML-JAC', outcome: 'yes' },
      ],
      req,
    ),
    /combo market cannot be used/,
  );

  // Finding 7: reject between market, non-.5 floors, missing event_ticker
  await assert.rejects(
    validateKalshiLegs(
      [{ ticker: 'TEMP-T47', outcome: 'yes', tie: { ticker: 'TEMP-B46.5', outcome: 'yes' } }],
      req,
    ),
    /greater-than line markets/,
  );
  await assert.rejects(
    validateKalshiLegs(
      [{ ticker: 'CPI-42', outcome: 'yes', tie: { ticker: 'CPI-32', outcome: 'yes' } }],
      req,
    ),
    /half-point thresholds/,
  );
  await assert.rejects(
    validateKalshiLegs(
      [{ ticker: 'NOEV-35', outcome: 'yes', tie: { ticker: 'SP-JAC2', outcome: 'yes' } }],
      req,
    ),
    /same Kalshi event/,
  );

  // Missing ticker, decided leg, wrong team, wrong step, wrong direction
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
  await assert.rejects(
    validateKalshiLegs(
      [{ ticker: 'SP-JAC3', outcome: 'yes', tie: { ticker: 'SP-WAS2', outcome: 'yes' } }],
      req,
    ),
    /same team or player/,
  );
  await assert.rejects(
    validateKalshiLegs(
      [{ ticker: 'SP-JAC3', outcome: 'yes', tie: { ticker: 'SP-JAC1', outcome: 'yes' } }],
      req,
    ),
    /one point beside/,
  );
  await assert.rejects(
    validateKalshiLegs(
      [{ ticker: 'SP-JAC2', outcome: 'yes', tie: { ticker: 'SP-JAC3', outcome: 'yes' } }],
      req,
    ),
    /one point beside/,
  );

  // Finding 3 & 4: checkTrade enforces stakeBack==price even when knownInstrument=true, and forbids short opens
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
        price: '0.60',
        fee: '0',
        platform: 'DraftKings',
        executedAt: '2026-10-15T12:00:00Z',
        note: '',
      },
      { knownInstrument: true, kalshiRequest: req },
    ),
    /stakeBack must match/,
  );
  await assert.rejects(
    checkTrade(
      {
        type: 'trade',
        instrument: wholeInst,
        quantity: '-100',
        price: '0.99',
        fee: '0',
        platform: 'DraftKings',
        executedAt: '2026-10-15T12:00:00Z',
        note: '',
      },
      { knownInstrument: false, kalshiRequest: req },
    ),
    /only be opened by buying/,
  );
});

test('Public trade and positionBook expose bet, legs, and follows without leaking private fields', () => {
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
  assert.equal(pub.instrument.legs?.[0].follows, 'A');
  assert.equal(pub.instrument.legs?.[1].follows, 'NO: C');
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

test('calculate rejects any ledger state where a leg-based position drops below zero', () => {
  const parlay = buildLegInstrument({
    legs: [
      { ticker: 'LEG-A', outcome: 'yes' },
      { ticker: 'LEG-B', outcome: 'yes' },
    ],
  });
  const start = ev({ type: 'initial', amount: '100', note: '' });
  const buy = ev({
    type: 'trade',
    instrument: parlay,
    quantity: '100',
    price: '0.25',
    fee: '0',
    platform: 'DraftKings',
    executedAt: '2026-10-01T18:00:00Z',
    note: '',
  });
  const sell = ev({
    type: 'trade',
    instrument: parlay,
    quantity: '-100',
    price: '0.80',
    fee: '0',
    platform: 'DraftKings',
    executedAt: '2026-10-01T19:00:00Z',
    note: '',
  });
  const terms = { stake: '100', rebuyBelow: '20' };
  assert.doesNotThrow(() => calculate([start, buy, sell], terms));
  // Voiding the buy leaves an orphaned sale (-100) which must throw.
  assert.throws(
    () => calculate([start, { ...buy, voidedAt: '2026-10-01T19:05:00Z' }, sell], terms),
    /negative quantity of a leg-based position/,
  );
  // Changing stakeBack on a partly sold whole-line buy orphans the old-ID sale and must throw.
  const wholeA = buildLegInstrument({
    legs: [{ ticker: 'W-4', outcome: 'yes', tie: { ticker: 'W-3', outcome: 'yes' } }],
    stakeBack: '0.5',
  });
  const wholeB = buildLegInstrument({
    legs: [{ ticker: 'W-4', outcome: 'yes', tie: { ticker: 'W-3', outcome: 'yes' } }],
    stakeBack: '0.6',
  });
  const wBuyEdited = ev({
    type: 'trade',
    instrument: wholeB,
    quantity: '100',
    price: '0.6',
    fee: '0',
    platform: 'DraftKings',
    executedAt: '2026-10-01T18:00:00Z',
    note: '',
  });
  const wPartialSell = ev({
    type: 'trade',
    instrument: wholeA,
    quantity: '-50',
    price: '0.55',
    fee: '0',
    platform: 'DraftKings',
    executedAt: '2026-10-01T19:00:00Z',
    note: '',
  });
  assert.throws(
    () => calculate([start, wBuyEdited, wPartialSell], terms),
    /negative quantity of a leg-based position/,
  );
});

test('loadInstrumentContract marks a tied parlay needsAdmin before Kalshi finalizes status', async () => {
  const tiedParlay = buildLegInstrument({
    legs: [
      { ticker: 'DET-M', outcome: 'yes', tie: { ticker: 'DET-T', outcome: 'yes' } },
      { ticker: 'DET-2', outcome: 'yes' },
    ],
  });
  const mkts: Record<string, any> = {
    'DET-M': {
      ticker: 'DET-M',
      event_ticker: 'ED1',
      status: 'determined',
      result: 'no',
      expected_expiration_time: '2026-12-30T02:00:00Z',
    },
    'DET-T': {
      ticker: 'DET-T',
      event_ticker: 'ED1',
      status: 'determined',
      result: 'yes',
      expected_expiration_time: '2026-12-30T02:00:00Z',
    },
    'DET-2': {
      ticker: 'DET-2',
      event_ticker: 'ED2',
      status: 'determined',
      result: 'yes',
      expected_expiration_time: '2026-12-30T02:00:00Z',
    },
  };
  const kalshi = (async (url: any) => {
    const id = String(url).split('/').pop()!;
    return Response.json({ market: mkts[id] });
  }) as typeof fetch;

  const determinedTie = await loadInstrumentContract(tiedParlay, kalshi);
  assert.equal(determinedTie.paid, null);
  assert.equal(determinedTie.needsAdmin, true);

  // Also while main already determined no and tie has not posted a result yet
  mkts['DET-T'].status = 'closed';
  mkts['DET-T'].result = '';
  const pendingTie = await loadInstrumentContract(tiedParlay, kalshi);
  assert.equal(pendingTie.paid, null);
  assert.equal(pendingTie.needsAdmin, true);
});
