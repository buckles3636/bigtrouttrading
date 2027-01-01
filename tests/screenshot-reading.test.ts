// What real screenshots got wrong: amounts, times, contract wording, missing matchups and names.
import assert from 'node:assert/strict';
import test from 'node:test';
import { platformName } from '../shared/platforms.ts';
import { isReady, sideLooksWrong } from '../shared/review-card.ts';
import { textMatchesName } from '../server/kalshi-search.ts';
import { extractTradesFromImages, type ExtractedTrade } from '../server/screenshot-ai.ts';
import { payoutFitsOdds, readUnits } from '../server/screenshot-amounts.ts';
import { buildReviewCards } from '../server/screenshot-matcher.ts';
import { parseExtractedTime } from '../server/screenshot-time.ts';
import { hasSecondCondition, readWording, unknownWords } from '../server/screenshot-wording.ts';
import { entryText } from '../src/entry-text.ts';
import { leg, mkAiWorld, mkMkt, trade } from './screenshot-helpers.ts';

const nobody = { ownEvents: [], holdings: [], alpacaConfigured: true };
const DAY = '27JAN02';
const NFL = `${DAY}WASJAC`;
const NBA = `${DAY}DALHOU`;
const game = 'WAS Commanders @ JAX Jaguars';

/** One NFL, one NBA and two college games with the contracts the tests bet on. */
const world = (ai: unknown = null) =>
  mkAiWorld(
    {
      KXNFLGAME: [[`KXNFLGAME-${NFL}`, 'Washington vs Jacksonville']],
      KXNBAGAME: [[`KXNBAGAME-${NBA}`, 'Dallas vs Houston']],
      KXNBAPTS: [[`KXNBAPTS-${NBA}`, 'Dallas vs Houston: Points']],
      KXNCAAMBGAME: [
        [`KXNCAAMBGAME-${DAY}KUKSU`, 'Kansas vs Kansas St.'],
        [`KXNCAAMBGAME-${DAY}ARIASU`, 'Arizona vs Arizona St.'],
      ],
    },
    {
      [`KXNFLGAME-${NFL}`]: [
        mkMkt(`KXNFLGAME-${NFL}`, 'JAC', 'Jacksonville wins', null, { team: 'Jacksonville' }),
        mkMkt(`KXNFLGAME-${NFL}`, 'WAS', 'Washington wins', null, { team: 'Washington' }),
      ],
      [`KXNFLSPREAD-${NFL}`]: [3.5, 7.5].flatMap((line) =>
        ['Jacksonville', 'Washington'].map((team) =>
          mkMkt(
            `KXNFLSPREAD-${NFL}`,
            `${team.slice(0, 3).toUpperCase()}${Math.ceil(line)}`,
            `${team} wins by over ${line} points?`,
            line,
            { team },
          ),
        ),
      ),
      [`KXNFLTOTAL-${NFL}`]: [
        mkMkt(`KXNFLTOTAL-${NFL}`, '46', 'Full Game: over 45.5 points scored?', 45.5),
      ],
      [`KXNFL1HTOTAL-${NFL}`]: [
        mkMkt(`KXNFL1HTOTAL-${NFL}`, '25', '1st Half: over 24.5 points scored?', 24.5),
      ],
      [`KXNFLTEAMTOTAL-${NFL}`]: [
        mkMkt(`KXNFLTEAMTOTAL-${NFL}`, 'JAC25', 'Jacksonville over 24.5 points scored', 24.5, {
          team: 'Jacksonville',
        }),
      ],
      [`KXNBAPTS-${NBA}`]: [
        ['Avery Stone', 24.5],
        ['Marcus Hale', 19.5],
        ['Miles Hale', 19.5],
      ].map(([player, line]) =>
        mkMkt(
          `KXNBAPTS-${NBA}`,
          `${String(player).replace(' ', '').toUpperCase()}-${Number(line) + 0.5}`,
          `${player}: ${Number(line) + 0.5}+ points`,
          Number(line),
          { basketball_player: player },
        ),
      ),
      [`KXNCAAMBGAME-${DAY}KUKSU`]: [
        mkMkt(`KXNCAAMBGAME-${DAY}KUKSU`, 'KU', 'Kansas wins', null, { team: 'Kansas' }),
        mkMkt(`KXNCAAMBGAME-${DAY}KUKSU`, 'KSU', 'Kansas St. wins', null, { team: 'Kansas St.' }),
      ],
      [`KXNCAAMBGAME-${DAY}ARIASU`]: [
        mkMkt(`KXNCAAMBGAME-${DAY}ARIASU`, 'ARI', 'Arizona wins', null, { team: 'Arizona' }),
      ],
    },
    ai,
  );
const read = async (over: Partial<ExtractedTrade>, context: any = nobody, ai?: unknown) =>
  (await buildReviewCards([trade(over)], context, world(ai)))[0];
const bet = { stake: 50, odds: -110, payout: 95.45, eventDate: '2027-01-02' };

test('fault 1: the price that fits the total wins, and a mismatch is never ticked', async () => {
  const option: Partial<ExtractedTrade> = {
    app: 'Robinhood',
    type: 'option',
    symbol: 'AAPL',
    optionExpiry: '2027-01-15',
    optionStrike: 270,
    optionType: 'call',
    quantity: 2,
    stake: 870,
  };
  const filled = await read({ ...option, price: 4.35, priceLabel: 'Filled at', limitPrice: 4.4 });
  assert.equal(filled.price, '4.35');
  assert.equal(filled.selected, true);

  // Only the limit price was read: it does not fit 2 x 100 x 4.35.
  const wrong = await read({ ...option, price: 4.4, priceLabel: 'Price' });
  assert.equal(wrong.selected, false);
  assert.match(wrong.warnings[0], /does not match the total/);
  assert.equal(wrong.matchQuality, 'check');

  const units = (over: Partial<ExtractedTrade>) => readUnits(trade(over));
  assert.equal(units({ quantity: 2, price: 10, priceLabel: 'Limit price' }).price, '');
  // The total may include the fee, and its cents may be rounded.
  assert.equal(units({ quantity: 3, price: 10, stake: 30.5, fee: 0.5 }).warning, null);
  assert.equal(units({ quantity: 0.0137, price: 72992.7, stake: 1000 }).warning, null);
  assert.match(units({ quantity: 3, price: 10, stake: 40, fee: 0.5 }).warning!, /does not match/);

  assert.equal(payoutFitsOdds(50, -110, 95.45), true);
  assert.equal(payoutFitsOdds(50, -110, 45.45), false);
});

test('fault 2: AM, PM and US time zones hold in every date form', () => {
  const at = (s: string) => parseExtractedTime(s).executedAt;
  for (const s of [
    '2027-01-01 1:12 PM ET',
    'Jan 1, 2027, 1:12 PM ET',
    '1/1/2027 1:12pm EST',
    '1 January 2027 at 12:12 p.m. CT',
    '01/01/27 10:12 AM PT',
    '2027-01-01T13:12:00-05:00',
  ])
    assert.equal(at(s), '2027-01-01T18:12:00.000Z', s);
  assert.equal(at('2026-12-31 12:30 AM ET'), '2026-12-31T05:30:00.000Z');
  assert.equal(at('2026-12-31 12:30 PM ET'), '2026-12-31T17:30:00.000Z');
  assert.equal(at('2026-12-31 11:30 PM PT'), '2027-01-01T07:30:00.000Z');
  assert.equal(at('July 4, 2026 9:00 AM ET'), '2026-07-04T13:00:00.000Z');

  assert.equal(parseExtractedTime('1/1/2027 1:12 PM').executedLocal, '2027-01-01T13:12');
  // 1:12 without AM or PM could be either, and nothing was traded in the future.
  const missing = { executedAt: null, executedLocal: null };
  assert.deepEqual(parseExtractedTime('2027-01-01 1:12 ET'), missing);
  assert.deepEqual(parseExtractedTime('2099-01-01 1:12 PM ET'), missing);
});

test('fault 3: a current price never becomes the entry price', async () => {
  const holding: Partial<ExtractedTrade> = { type: 'stock', symbol: 'AAPL', quantity: 8 };
  for (const shown of [
    { price: 271.9, time: null },
    { price: 271.9, priceLabel: 'Last price' },
    { currentPrice: 271.9, stake: 2175.2 },
  ]) {
    const card = await read({ ...holding, ...shown });
    assert.equal(card.price, '');
    assert.ok(card.missingFields.includes('price'));
    assert.equal(card.selected, false);
  }
  const listed = await read({ ...holding, symbol: null, pickedTeamOrPlayer: 'AAPL' });
  assert.equal(listed.instrument?.providerId, 'AAPL');
  const average = await read({ ...holding, price: 250, priceLabel: 'Average cost', time: null });
  assert.equal(average.price, '250');
});

test('fault 4: game contracts reach their Kalshi contract with the right side', async () => {
  const contract = async (exactWording: string, side: 'yes' | 'no', over = {}) => {
    const card = await read({
      app: 'Kalshi',
      type: 'prediction',
      // How the reader describes these: no usable market and "Yes" as the pick.
      market: 'other',
      pickedTeamOrPlayer: side === 'yes' ? 'Yes' : 'No',
      game,
      eventDate: '2027-01-02',
      quantity: 100,
      price: 0.5,
      stake: 50,
      exactWording,
      side,
      ...over,
    });
    assert.equal(card.sportsbook, false);
    assert.equal(card.selected, true, `${exactWording}: ${card.matchQuality}`);
    return `${card.instrument?.providerId}:${card.instrument?.outcome}`;
  };
  const SP = `KXNFLSPREAD-${NFL}`;
  assert.equal(await contract('Jacksonville wins by over 7.5 points?', 'yes'), `${SP}-JAC8:yes`);
  assert.equal(await contract('Jacksonville wins by over 7.5 points?', 'no'), `${SP}-JAC8:no`);
  assert.equal(
    await contract('Full Game: over 45.5 points scored?', 'no'),
    `KXNFLTOTAL-${NFL}-46:no`,
  );
  // "Under 45.5: Yes" is the NO side of "over 45.5".
  assert.equal(
    await contract('Total points: Under 45.5', 'yes', { app: 'Robinhood' }),
    `KXNFLTOTAL-${NFL}-46:no`,
  );
  assert.equal(
    await contract('Jacksonville over 24.5 points scored', 'yes'),
    `KXNFLTEAMTOTAL-${NFL}-JAC25:yes`,
  );
  assert.equal(await contract('Jacksonville wins', 'no'), `KXNFLGAME-${NFL}-JAC:no`);
  assert.equal(
    await contract('Avery Stone: 25+ points', 'yes', { game: 'Dallas vs Houston' }),
    `KXNBAPTS-${NBA}-AVERYSTONE-25:yes`,
  );
  // A side that could not be read is asked for.
  const noSide = await read({
    app: 'Robinhood',
    type: 'prediction',
    exactWording: 'Total points: Over 45.5',
    game,
    quantity: 50,
    price: 0.5,
  });
  assert.equal(noSide.selected, false);
  assert.match(noSide.matchWarnings[0], /YES or NO/);
  // The day of the trade taken for the day of the game: the right contract, but to be checked.
  const undated = await read({
    app: 'Kalshi',
    type: 'prediction',
    exactWording: 'Jacksonville wins by over 7.5 points?',
    game,
    side: 'yes',
    quantity: 100,
    price: 0.5,
    time: 'Dec 30, 2026 2:14 PM EST',
    eventDate: '2026-12-30',
  });
  assert.equal(undated.instrument?.providerId, `${SP}-JAC8`);
  assert.deepEqual([undated.matchQuality, undated.selected], ['check', false]);
  // Without the name of the winner nothing is guessed.
  const unnamed = await read({
    app: 'Robinhood',
    type: 'prediction',
    exactWording: 'Washington vs Jacksonville - Winner',
    market: 'winner',
    pickedTeamOrPlayer: 'Yes',
    side: 'yes',
    quantity: 75,
    price: 0.73,
  });
  assert.equal(unnamed.matchQuality, 'none');
  assert.equal(unnamed.alternatives.length, 2);
});

test('fault 5: player bets find the game, and without one offer the possible players', async () => {
  const prop = { ...bet, market: 'player_stat', stat: 'Points', overUnder: 'over' } as const;
  const shown = await read({
    ...prop,
    exactWording: 'M. Hale 20+ Points',
    pickedTeamOrPlayer: 'Marcus Hale',
    line: 19.5,
    game: 'DAL Mavericks @ HOU Rockets',
  });
  assert.equal(shown.instrument?.providerId, `KXNBAPTS-${NBA}-MARCUSHALE-20`);
  assert.equal(shown.selected, true);

  const noGame = { ...prop, teamsOrPlayer: ['Avery Stone'], pickedTeamOrPlayer: 'Avery Stone' };
  const found = await read({ ...noGame, exactWording: 'Avery Stone 25+ Points', line: 25 });
  assert.equal(found.instrument?.providerId, `KXNBAPTS-${NBA}-AVERYSTONE-25`);
  assert.equal(found.matchQuality, 'exact');

  const unclear = await read({
    ...prop,
    exactWording: 'M. Hale 20+ Points',
    teamsOrPlayer: ['M. Hale'],
    pickedTeamOrPlayer: 'M. Hale',
    line: 19.5,
  });
  assert.equal(unclear.selected, false);
  assert.equal(unclear.alternatives.length, 2);
});

test('fault 6: college nicknames lead to the right school or to a check', async () => {
  const school = (shown: string, kalshi: string) => textMatchesName(kalshi, shown, 'ncaamb');
  assert.equal(school('Kansas Jayhawks', 'Kansas'), true);
  assert.equal(school('Kansas State Wildcats', 'Kansas St.'), true);
  assert.equal(school('Kansas State Wildcats', 'Kansas'), false);
  assert.equal(school('Miami (OH) RedHawks', 'Miami (FL)'), false);
  assert.equal(school('North Carolina Tar Heels', 'North Carolina Central'), false);

  const moneyline = (pick: string, other: string) =>
    read({
      ...bet,
      league: 'NCAAB',
      market: 'winner',
      exactWording: `${pick} Moneyline`,
      pickedTeamOrPlayer: pick,
      teamsOrPlayer: [pick, other],
    });
  const kansas = await moneyline('Kansas State Wildcats', 'Kansas Jayhawks');
  assert.equal(kansas.instrument?.providerId, `KXNCAAMBGAME-${DAY}KUKSU-KSU`);
  assert.equal(kansas.selected, true);

  const unknown = await moneyline('Arizona Desert Foxes', 'Arizona State Sun Devils');
  assert.notEqual(unknown.matchQuality, 'exact');
  assert.equal(unknown.selected, false);
});

test('fault 7: an order for shares or coins is never "won", an unfilled one never ticked', async () => {
  const order = {
    type: 'crypto',
    symbol: 'BTC',
    quantity: 1,
    price: 9,
    priceLabel: 'Filled',
  } as const;
  const completed = await read({ ...order, status: 'won' });
  assert.equal(completed.alreadyDecided, false);
  assert.deepEqual(
    completed.warnings.filter((w) => /already/.test(w)),
    [],
  );
  const waiting = await read({ ...order, type: 'stock', symbol: 'AAPL', status: 'pending' });
  assert.equal(waiting.selected, false);
  assert.match(waiting.warnings[0], /not filled/);
});

test('fault 8: the app name is no league, and a parlay keeps all its legs', async () => {
  const parlay: Partial<ExtractedTrade> = {
    type: 'parlay',
    league: 'DraftKings Sportsbook',
    exactWording: '2 Pick Parlay',
    stake: 10,
    odds: 264,
    payout: 36.4,
    eventDate: '2027-01-02',
    legs: [
      leg({
        exactWording: 'JAX Jaguars',
        pickedTeamOrPlayer: 'JAX Jaguars',
        market: 'winner',
        game,
      }),
      leg({ exactWording: 'Over 45.5', market: 'total', overUnder: 'over', line: 45.5, game }),
    ],
  };
  const card = await read(parlay);
  assert.deepEqual(
    card.legs.map((l) => l.ticker),
    [`KXNFLGAME-${NFL}-JAC`, `KXNFLTOTAL-${NFL}-46`],
  );
  assert.equal(card.selected, true);

  const cropped = await read({ ...parlay, exactWording: '3 Pick Parlay' });
  assert.equal(cropped.selected, false);
  assert.match(cropped.warnings[0], /says 3 legs, but 2/);
});

test('fault 9: a cash-out uses the amount paid out, never the payout the bet had promised', async () => {
  const instrument = {
    id: `kalshi:KXNFLSPREAD-${NFL}-JAC8:yes`,
    label: 'Jacksonville wins by over 7.5 points?',
    kind: 'prediction' as const,
    multiplier: '1',
    currency: 'USD' as const,
    provider: 'kalshi' as const,
    providerId: `KXNFLSPREAD-${NFL}-JAC8`,
    outcome: 'yes' as const,
  };
  const held = { ...nobody, holdings: [{ instrument, quantity: '95.45', quote: null }] };
  const closed: Partial<ExtractedTrade> = {
    ...bet,
    game,
    action: 'sell',
    status: 'cashed_out',
    market: 'spread',
    exactWording: 'JAX Jaguars -7.5',
    pickedTeamOrPlayer: 'JAX Jaguars',
    line: -7.5,
  };
  const card = await read({ ...closed, cashOut: 46.2 }, held);
  assert.deepEqual([card.stake, card.quantity, card.selected], ['46.2', '95.45', true]);
  assert.equal(Number(card.price).toFixed(4), '0.4840');

  const unknown = await read(closed, held);
  assert.deepEqual([unknown.stake, unknown.price, unknown.selected], ['', '', false]);
  assert.ok(unknown.missingFields.includes('stake'));
});

test('sportsbook cards keep stake and payout, and the tape rounds the price', async () => {
  const card = await read({
    app: 'DraftKings Sportsbook',
    market: 'winner',
    exactWording: 'JAX Jaguars',
    pickedTeamOrPlayer: 'JAX Jaguars',
    game,
    eventDate: '2027-01-02',
    stake: 10,
    payout: 14.17,
  });
  assert.equal(card.platform, 'DraftKings');
  assert.deepEqual([card.sportsbook, card.stake, card.payout], [true, '10', '14.17']);
  assert.equal(card.price, '0.705716302047');
  assert.equal(
    entryText({ type: 'trade', quantity: '14.17', price: card.price, instrument: card.instrument }),
    'Bought 14.17 Jacksonville wins at 70.6¢',
  );
  assert.match(
    entryText({ type: 'trade', quantity: '2', price: '4.35', instrument: { kind: 'option' } }),
    /\$4\.35$/,
  );
  assert.equal(isReady(card), true);
  assert.equal(isReady({ ...card, missingFields: ['time'] }), false);
  assert.equal(isReady({ ...card, warnings: ['Check this.'] }), false);
});

test('a price warns about a flipped side only when it is clearly the other one', () => {
  const warns = (price: string, yesAsk: string, noAsk: string) =>
    !!sideLooksWrong('yes', price, { yesAsk, noAsk });
  assert.equal(warns('0.30', '0.72', '0.29'), true);
  assert.equal(warns('0.46', '0.57', '0.44'), false);
  assert.equal(warns('0.45', '0.28', '0.73'), false);
});

test('app names select the listed platform', () => {
  for (const [shown, listed] of [
    ['DRAFTKINGS SPORTSBOOK', 'DraftKings'],
    ['Draft Kings', 'DraftKings'],
    ['Kalshi, Inc.', 'Kalshi'],
    ['Robinhood Markets', 'Robinhood'],
    ['Coinbase Advanced', 'Coinbase'],
    ['Schwab', 'Charles Schwab'],
    ['Fidelity Investments', 'Fidelity'],
    ['FanDuel Sportsbook', 'FanDuel'],
    ['', ''],
  ])
    assert.equal(platformName(shown), listed);
});

test('wording settles line, period and market', () => {
  const words = (exactWording: string, over = {}, isContract = true) => {
    const l = readWording(leg({ game, exactWording, ...over }), isContract);
    return [l.market, l.pickedTeamOrPlayer, l.line, l.overUnder, l.period];
  };
  assert.deepEqual(words('Jacksonville wins 1H by over 3.5 points?'), [
    'spread',
    'Jacksonville',
    3.5,
    null,
    '1H',
  ]);
  assert.deepEqual(words('Will Jacksonville score at least 25 points?').slice(0, 4), [
    'team_total',
    'Jacksonville',
    24.5,
    'over',
  ]);
  // One team's points are never taken for the game total.
  assert.notEqual(words('Total points scored by Jacksonville: over 24.5')[0], 'total');
  assert.equal(words('Jacksonville wins', { market: 'future' })[0], 'winner');
  assert.equal(words('Jacksonville wins the AFC title', { market: 'future' })[0], 'future');
  // Touchdowns are not the score, so this is never the points total.
  assert.equal(words('Over 4.5 total touchdowns')[0], 'other');
  assert.deepEqual(
    words(
      '25+ Points',
      { market: 'player_stat', pickedTeamOrPlayer: 'Avery Stone', line: 25 },
      false,
    )[2],
    24.5,
  );
});

test('the AI is asked again once, and only when it gave no answer', async () => {
  const read = async (answers: (Error | Response)[], options = {}) => {
    let calls = 0;
    const request = (async () => {
      const answer = answers[calls++];
      if (answer instanceof Error) throw answer;
      return answer;
    }) as typeof fetch;
    const result = await extractTradesFromImages([], { apiKey: 'x', request, ...options }).then(
      (r) => r.trades.length,
      (e: Error) => e.message,
    );
    return [calls, result];
  };
  const ok = () =>
    Response.json({
      status: 'completed',
      output: [
        {
          type: 'message',
          content: [{ type: 'output_text', text: '{"trades":[{}],"warnings":[]}' }],
        },
      ],
    });
  const timeout = new DOMException('late', 'TimeoutError');
  const tooLong = 'Reading the screenshot took too long. Try again.';
  assert.deepEqual(await read([timeout, ok()]), [2, 1]);
  assert.deepEqual(await read([new TypeError('fetch failed'), ok()]), [2, 1]);
  assert.deepEqual(await read([timeout, timeout]), [2, tooLong]);
  // No second try without time for it, after the player left, or after a real answer.
  assert.deepEqual(await read([timeout], { timeoutMs: 1_000 }), [1, tooLong]);
  assert.equal((await read([timeout], { signal: AbortSignal.abort() }))[0], 1);
  assert.equal((await read([new Response('{}', { status: 500 })]))[0], 1);
});

const NOW = Date.parse('2027-01-01T20:00:00Z');
const readNow = async (over: Partial<ExtractedTrade>) =>
  (await buildReviewCards([trade(over)], nobody, { ...world(), now: NOW }))[0];
const jaxTotal = { exactWording: 'Over 45.5', market: 'total', overUnder: 'over' } as const;
const kalshi: Partial<ExtractedTrade> = {
  app: 'Kalshi',
  type: 'prediction',
  exactWording: 'Jacksonville wins by over 7.5 points?',
  game,
  eventDate: '2027-01-02',
  side: 'yes',
  quantity: 100,
  price: 0.5,
  priceLabel: 'Average price',
};
const stock: Partial<ExtractedTrade> = {
  app: 'Robinhood',
  type: 'stock',
  symbol: 'AAPL',
  quantity: 20,
  price: 219.1,
  priceLabel: 'Average price',
};
const isUnticked = (card: Awaited<ReturnType<typeof read>>, label = '') => {
  assert.equal(card.selected, false, label);
  assert.notEqual(card.matchQuality, 'exact', label);
};

test('a parlay that shows one leg, or too low a price for its legs, is never ticked', async () => {
  const jax = leg({
    exactWording: 'JAX Jaguars',
    pickedTeamOrPlayer: 'JAX Jaguars',
    market: 'winner',
    game,
  });
  const parlay = { ...bet, exactWording: 'Same Game Parlay', odds: null };
  for (const type of ['parlay', 'sports_bet'] as const) {
    const cutOff = await readNow({ ...parlay, type, legs: [jax] });
    isUnticked(cutOff, type);
    assert.equal(cutOff.instrument, null);
    assert.match(cutOff.warnings[0], /parlay, but [01] could be read/);
  }
  // Two legs at 50¢ cost about 25¢ together; 10¢ means that more legs were bet on.
  const legs = [jax, leg({ ...jaxTotal, line: 45.5, game })];
  const both = { ...parlay, type: 'parlay', stake: 25, payout: 100, legs } as const;
  assert.equal((await readNow(both)).selected, true);
  const cheap = await readNow({ ...both, stake: 10 });
  isUnticked(cheap);
  assert.match(cheap.warnings[0], /no leg is missing/);
});

test('a contract price that was read wins over a total that includes the fee', async () => {
  const noCount = { ...kalshi, quantity: null, stake: 51.75, fee: 1.75 };
  for (const payout of [100, null]) {
    const card = await readNow({ ...noCount, payout });
    assert.deepEqual([card.quantity, card.price, card.fee], ['100', '0.5', '1.75']);
    assert.equal(card.selected, true);
  }
  // 103.5 contracts: a fee that was not read is in the total.
  assert.ok((await readNow({ ...noCount, fee: null })).missingFields.includes('quantity'));
  isUnticked(await readNow({ ...kalshi, payout: 120 }));
  isUnticked(await readNow({ ...noCount, payout: 100, stake: 60 }));
  // What a sale paid out is no number of contracts.
  assert.equal(
    readUnits(trade({ ...noCount, action: 'sell', payout: 50, stake: null }), { isContract: true })
      .quantity,
    '',
  );
});

test('an order counts only once it is filled, and a limit price only with a fill', async () => {
  const limit = { price: 0.5, priceLabel: 'Limit price', stake: 50 };
  for (const over of [
    { status: 'cancelled', statusWords: null },
    { status: 'open', statusWords: 'Canceled' },
    { status: 'open', statusWords: 'Order rejected' },
    { status: null, statusWords: 'Expired' },
  ] as const) {
    isUnticked(await readNow({ ...kalshi, ...over }), over.statusWords ?? over.status);
    isUnticked(await readNow({ ...kalshi, ...limit, ...over }));
    isUnticked(await readNow({ ...stock, ...over }));
  }
  isUnticked(await readNow({ ...bet, ...jaxTotal, line: 45.5, game, statusWords: 'Void' }));

  const stockLimit = { ...stock, price: null, priceLabel: null, limitPrice: 219.1, stake: 4382 };
  for (const status of ['open', null] as const) {
    const unproven = await readNow({ ...stockLimit, status, statusWords: null });
    isUnticked(unproven);
    assert.equal(unproven.price, '');
    assert.match(unproven.warnings[0], /does not show that this order was filled/);
  }
  isUnticked(
    await readNow({
      ...stock,
      price: null,
      priceLabel: null,
      stake: 4382,
      statusWords: 'Submitted',
    }),
  );
  const filled = await readNow(stockLimit);
  assert.deepEqual([filled.price, filled.selected], ['219.1', true]);
});

test('a partly filled order uses the filled quantity and is not ticked', async () => {
  for (const over of [
    { filledQuantity: 8 },
    { statusWords: '8 of 20 filled' },
    { statusWords: 'Filled 8/20' },
  ]) {
    const partly = await readNow({ ...stock, ...over });
    isUnticked(partly);
    assert.equal(partly.quantity, '8');
    assert.match(partly.warnings[0], /part of this order/);
  }
  const none = await readNow({ ...stock, filledQuantity: 0 });
  isUnticked(none);
  assert.match(none.warnings[0], /not filled yet/);
  for (const over of [{ filledQuantity: 20 }, { statusWords: 'Filled 1/1, 9:31 AM' }]) {
    const whole = await readNow({ ...stock, ...over });
    assert.deepEqual([whole.quantity, whole.selected], ['20', true]);
  }
});

test('without a printed game date only a bet from today is certain', async () => {
  const undated = { ...bet, eventDate: null };
  const jaguars = { ...undated, exactWording: 'JAX Jaguars Moneyline', market: 'winner' } as const;
  const bets: Partial<ExtractedTrade>[] = [
    {
      ...undated,
      exactWording: 'Avery Stone Over 24.5 Points',
      market: 'player_stat',
      stat: 'Points',
      pickedTeamOrPlayer: 'Avery Stone',
      overUnder: 'over',
      line: 24.5,
      league: 'NBA',
    },
    { ...jaguars, pickedTeamOrPlayer: 'JAX Jaguars', teamsOrPlayer: ['JAX Jaguars'] },
    { ...jaguars, pickedTeamOrPlayer: 'JAX Jaguars', game },
  ];
  for (const over of bets) {
    const label = over.exactWording!;
    const today = await readNow({ ...over, time: 'Jan 1, 2027 1:12 PM ET' });
    assert.deepEqual([today.matchQuality, today.selected], ['exact', true], label);
    const earlier = await readNow({ ...over, time: 'Dec 30, 2026 1:12 PM ET' });
    assert.equal(earlier.instrument?.providerId, today.instrument?.providerId);
    isUnticked(earlier, label);
    assert.match(earlier.matchWarnings[0], /date of the game/);
  }
});

test('the side must agree with its printed words, and "Matched" never stands next to a warning', async () => {
  const over44: Partial<ExtractedTrade> = { ...kalshi, exactWording: 'Over 45.5 points scored' };
  const outcome = async (over: Partial<ExtractedTrade>) => {
    const card = await readNow({ ...over44, ...over });
    return [card.instrument?.outcome, card.matchQuality, card.selected];
  };
  const side = 'yes';
  assert.deepEqual(await outcome({ side, sideWords: '120 Yes' }), ['yes', 'exact', true]);
  assert.deepEqual(await outcome({ side: 'no', sideWords: 'No 120' }), ['no', 'exact', true]);
  // The words win, but a contradiction is shown to the player.
  assert.deepEqual(await outcome({ side, sideWords: 'Bought No' }), ['no', 'check', false]);
  assert.deepEqual(await outcome({ side, sideWords: null }), ['yes', 'check', false]);
  const row = 'Bought No — Over 45.5 points scored';
  assert.deepEqual(await outcome({ side, sideWords: null, exactWording: row }), [
    'no',
    'check',
    false,
  ]);
  assert.deepEqual(await outcome({ side, sideWords: 'Yes', exactWording: row }), [
    'yes',
    'check',
    false,
  ]);

  const bonus = await readNow({ ...kalshi, bonusBet: true });
  assert.ok(bonus.warnings.length);
  isUnticked(bonus);
});

test('a distant line or another unit is not the same bet', async () => {
  const total = (line: number, exactWording = `Over ${line}`) =>
    readNow({ ...bet, ...jaxTotal, line, exactWording, game });
  assert.deepEqual(
    [(await total(44.5)).matchQuality, (await total(44.5)).selected],
    ['closest', true],
  );
  isUnticked(await total(14.5));
  isUnticked(await total(49.5));
  for (const wording of [
    'Largest lead over 45.5',
    'Total penalties over 45.5',
    'Race to 45.5 points',
    'First to 45.5 points',
  ])
    isUnticked(await total(45.5, wording), wording);

  const points = (line: number, exactWording = `Avery Stone Over ${line} Points`) =>
    readNow({
      ...bet,
      exactWording,
      market: 'player_stat',
      stat: 'Points',
      pickedTeamOrPlayer: 'Avery Stone',
      overUnder: 'over',
      line,
      game: 'Dallas vs Houston',
    });
  assert.equal((await points(24.5)).selected, true);
  isUnticked(await points(28.5));
  isUnticked(await points(24.5, 'Avery Stone Longest Streak Over 24.5 Points'));
});

test('an unknown time zone leaves the time open', () => {
  const missing = { executedAt: null, executedLocal: null };
  for (const zone of ['AKST', 'BST', 'AT', 'HST', 'Alaska time', '(IST)'])
    assert.deepEqual(parseExtractedTime(`Jan 1, 2027 9:12 AM ${zone}`), missing, zone);
  assert.deepEqual(parseExtractedTime('BST Jan 1, 2027 9:12 AM'), missing);
  for (const s of [
    'SAT, JAN 1, 2027 9:12 AM',
    '9:12 AM on Fri, Jan 1, 2027',
    '9:12 AM local time, 1/1/2027',
  ])
    assert.equal(parseExtractedTime(s).executedLocal, '2027-01-01T09:12', s);
});

test('a leg with two teams of its own does not take over the game of the parlay', async () => {
  const card = await readNow({
    ...bet,
    type: 'parlay',
    exactWording: '2 Pick Parlay',
    game,
    legs: [
      leg({ ...jaxTotal, line: 45.5, teamsOrPlayer: ['KC Chiefs', 'LA Chargers'], league: 'NFL' }),
      leg({ ...jaxTotal, line: 45.5 }),
    ],
  });
  assert.deepEqual(
    card.legs.map((l) => l.ticker),
    [null, `KXNFLTOTAL-${NFL}-46`],
  );
  isUnticked(card);
});

test('a period printed only beside the matchup is not the full game', async () => {
  const half = leg({
    ...jaxTotal,
    exactWording: 'Over 24.5',
    line: 24.5,
    game: 'WAS @ JAX - 1st Half',
  });
  const card = await readNow({ ...bet, ...half });
  assert.equal(card.instrument?.providerId, `KXNFL1HTOTAL-${NFL}-25`);
  isUnticked(card);
  // It may also be how far a live game has come.
  isUnticked(
    await readNow({
      ...bet,
      exactWording: 'JAX Jaguars',
      market: 'winner',
      pickedTeamOrPlayer: 'JAX Jaguars',
      game: 'WAS @ JAX - 2nd Quarter',
    }),
  );
});

test('a pick that joins a second condition is not followed by only one part', async () => {
  const dallas = 'Dallas vs Houston';
  const avery = {
    market: 'player_stat',
    stat: 'Points',
    pickedTeamOrPlayer: 'Avery Stone',
    overUnder: 'over',
    line: 24.5,
    game: dallas,
  } as const;
  const jaguars = { pickedTeamOrPlayer: 'Jacksonville Jaguars', game } as const;
  const winner = { ...jaguars, market: 'winner' } as const;
  const spread = { ...jaguars, market: 'spread', line: -3.5 } as const;
  const total = { ...jaxTotal, line: 45.5, game } as const;
  const check = async (over: Partial<ExtractedTrade>, selected: boolean) => {
    const card = await readNow({ ...bet, ...over });
    const label = `${over.exactWording}: ${card.matchQuality} ${card.matchWarnings}`;
    assert.ok(card.instrument, label);
    assert.deepEqual(
      [card.matchQuality, card.selected],
      selected ? ['exact', true] : ['check', false],
      label,
    );
  };
  for (const over of [
    { ...winner, exactWording: 'Jacksonville Jaguars & Over 45.5' },
    { ...winner, exactWording: 'Jacksonville Jaguars', stat: 'Moneyline / Total Points' },
    { ...winner, exactWording: 'Jacksonville Jaguars to win, over 45.5 points' },
    { ...winner, exactWording: 'Jacksonville Jaguars or Washington Commanders' },
    { ...spread, exactWording: 'Jacksonville Jaguars -3.5 & Over 45.5' },
    { ...spread, exactWording: 'Jacksonville Jaguars -3.5 Over 3.5' },
    { ...total, exactWording: 'Over 45.5 & Jacksonville Jaguars' },
    { ...total, exactWording: 'Over 45.5, Jacksonville Jaguars' },
    { ...total, exactWording: 'Over 45.5 Under 60.5' },
    { ...avery, exactWording: 'Avery Stone 25+ Points & HOU Rockets to Win' },
    { ...avery, exactWording: 'Avery Stone 25+ Points, HOU Rockets Moneyline' },
    { ...avery, exactWording: 'Avery Stone & Marcus Hale Over 24.5 Points' },
    { ...avery, exactWording: 'Avery Stone, Marcus Hale Over 24.5 Points' },
    { ...avery, exactWording: 'Avery Stone 25+ Points & 5+ Rebounds' },
    { ...avery, exactWording: 'Avery Stone 25+ Points & 25+ Rebounds' },
    { ...avery, exactWording: 'Avery Stone Over 24.5 Points + Rebounds' },
    { ...avery, exactWording: 'Avery Stone Over 24.5 Points Rebounds' },
  ] as Partial<ExtractedTrade>[])
    await check(over, false);
  const players = ['Avery Stone', 'Marcus Hale'];
  const two = { ...avery, game: null, teamsOrPlayer: players, league: 'NBA' };
  const both = leg({ ...two, exactWording: `${players.join(', ')} Over 24.5 Points` });
  assert.deepEqual(unknownWords(readWording(both, false)), ['marcus', 'hale']);
  for (const second of ['over 45.5 points scored', 'Washington over 7.5 points'])
    isUnticked(
      await readNow({
        ...kalshi,
        exactWording: `Jacksonville wins by over 7.5 points and ${second}`,
      }),
      second,
    );

  for (const over of [
    { ...winner, exactWording: 'Jacksonville Jaguars Moneyline (-110)' },
    {
      ...winner,
      exactWording: 'WAS Commanders (4-12) @ JAX Jaguars (12-4) — Jaguars, Sat, Jan 2, 4:30 PM ET',
    },
    { ...spread, exactWording: 'Jacksonville Jaguars −3.5 −110 Spread' },
    { ...total, exactWording: 'Over 45.5 Total Points O/U' },
    {
      ...total,
      exactWording: 'Over/Under — Over 45.5, Washington Commanders @ Jacksonville Jaguars',
    },
    { ...avery, exactWording: 'Avery Stone (HOU) 25+ Points' },
    { ...avery, exactWording: 'A. Stone Over 24.5 Points O/U', pickedTeamOrPlayer: 'Avery Stone' },
  ] as Partial<ExtractedTrade>[])
    await check(over, true);
  const title = 'Washington at Jacksonville: Spread — Jacksonville wins by over 7.5 points?';
  assert.equal((await readNow({ ...kalshi, exactWording: title })).selected, true);

  const joined = (over: Parameters<typeof leg>[0]) =>
    hasSecondCondition(readWording(leg(over), false));
  for (const stat of [
    'PTS + REB + AST',
    'Points, Rebounds & Assists',
    'Points and Rebounds',
    '3-Pointers Made',
    null,
  ])
    assert.equal(
      joined({
        ...avery,
        stat,
        exactWording: `Avery Stone Over 24.5 ${stat ?? 'Points + Assists'}`,
      }),
      false,
      `${stat}`,
    );
  const receiver = { ...avery, pickedTeamOrPlayer: 'Amon-Ra St. Brown', stat: 'Receptions' };
  assert.equal(
    joined({ ...receiver, line: 6.5, exactWording: 'Amon-Ra St. Brown 7+ Receptions' }),
    false,
  );
  const college = {
    market: 'winner',
    teamsOrPlayer: ['Texas A&M Aggies', 'William & Mary Tribe'],
  } as const;
  for (const pickedTeamOrPlayer of college.teamsOrPlayer)
    assert.equal(
      joined({
        ...college,
        teamsOrPlayer: [...college.teamsOrPlayer],
        pickedTeamOrPlayer,
        exactWording: `${pickedTeamOrPlayer} Moneyline`,
      }),
      false,
    );
  assert.equal(joined({ ...winner, exactWording: 'Jaguars 1st Half 2nd Half' }), true);
  const even = { ...total, line: 44, exactWording: 'Under 44 Total', overUnder: 'under' } as const;
  assert.equal(joined(even), false);
});
