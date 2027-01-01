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
import { readWording } from '../server/screenshot-wording.ts';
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
  // A limit price alone is not a fill, unless the total proves it.
  assert.equal(units({ quantity: 2, price: 10, priceLabel: 'Limit price' }).price, '');
  assert.equal(units({ quantity: 2, limitPrice: 10, stake: 20 }).price, '10');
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
