import test from 'node:test';
import assert from 'node:assert/strict';
import { kalshiTicker, resolveKalshi } from '../server/kalshi.ts';
test('Kalshi full links retain event identifier and ignore tracking parameters', () => {
  assert.equal(
    kalshiTicker('https://kalshi.com/markets/kxhighny/weather/kxhighny-26sep29?foo=bar'),
    'KXHIGHNY-26SEP29',
  );
  assert.equal(kalshiTicker('kxhighny-26sep29-t80'), 'KXHIGHNY-26SEP29-T80');
  for (const input of [
    'https://evil.com/markets/a',
    'https://kalshi.com.evil.com/markets/a',
    'https://user@kalshi.com/markets/a',
    'http://kalshi.com/markets/a',
    'https://kalshi.com/browse',
  ])
    assert.throws(() => kalshiTicker(input));
});
test('Event links return all contracts rather than guessing an outcome', async () => {
  const urls: string[] = [];
  const request = (async (url: any) => {
    urls.push(String(url));
    return urls.length === 1
      ? new Response('{}', { status: 404 })
      : Response.json({
          markets: [
            { ticker: 'EVENT-A', title: 'Above 80', yes_sub_title: '80 degrees' },
            { ticker: 'EVENT-B', title: 'Below 80' },
          ],
        });
  }) as typeof fetch;
  const r = await resolveKalshi('https://kalshi.com/markets/event/title/event-26', request);
  assert.equal(r.markets.length, 2);
  assert.equal(r.markets[0].ticker, 'EVENT-A');
  assert.ok(urls.every((u) => u.startsWith('https://external-api.kalshi.com/')));
});

test('GTA6 app link resolves nested contracts when top-level markets is empty', async () => {
  const request = (async (url: any) =>
    String(url).includes('/markets/')
      ? new Response('{}', { status: 404 })
      : Response.json({
          markets: [],
          event: {
            markets: [
              { ticker: 'KXGTA6-26NOV30', title: 'Before December 2026' },
              { ticker: 'GTA6-26DEC31', title: 'Before 2027' },
            ],
          },
        })) as typeof fetch;
  const r = await resolveKalshi(
    'https://kalshi.com/markets/kxgta6/grand-theft-auto-vi-release-date/GTA6?utm_source=kalshiapp_eventdetails',
    request,
  );
  assert.deepEqual(
    r.markets.map((m: any) => m.ticker),
    ['KXGTA6-26NOV30', 'GTA6-26DEC31'],
  );
});
test('Contracts present in both event response locations are deduplicated', async () => {
  const m = { ticker: 'GTA6-26DEC31', title: 'Before 2027' };
  const request = (async (url: any) =>
    String(url).includes('/markets/')
      ? new Response('{}', { status: 404 })
      : Response.json({ markets: [m], event: { markets: [m] } })) as typeof fetch;
  assert.equal((await resolveKalshi('GTA6', request)).markets.length, 1);
});
test('Series links ending in a page slug list open contracts from the series', async () => {
  const urls: string[] = [];
  const request = (async (url: any) => {
    const u = String(url);
    urls.push(u);
    if (!u.includes('series_ticker=')) return new Response('{}', { status: 404 });
    return Response.json({
      events: [
        {
          event_ticker: 'GTA6',
          markets: [
            { ticker: 'KXGTA6-26OCT31', status: 'finalized' },
            { ticker: 'KXGTA6-26NOV30', status: 'active', title: 'Before December 2026' },
          ],
        },
      ],
    });
  }) as typeof fetch;
  const r = await resolveKalshi('https://kalshi.com/markets/kxgta6/gta-6-release-date', request);
  assert.deepEqual(
    r.markets.map((m: any) => m.ticker),
    ['KXGTA6-26NOV30'],
  );
  assert.ok(urls.some((u) => u.includes('series_ticker=KXGTA6')));
  const bare = await resolveKalshi('https://kalshi.com/markets/kxgta6', request);
  assert.equal(bare.markets.length, 1);
});
test('A single-contract link also lists the other contracts in its event, with prices', async () => {
  const request = (async (url: any) => {
    const u = String(url);
    if (u.includes('/markets/GAME-TES'))
      return Response.json({
        market: {
          ticker: 'GAME-TES',
          event_ticker: 'GAME',
          title: 'Top Esports wins',
          yes_sub_title: 'Top Esports',
          yes_ask_dollars: '0.4700',
          no_ask_dollars: '0.5400',
        },
      });
    if (u.includes('/events/GAME'))
      return Response.json({
        event: {
          markets: [
            {
              ticker: 'GAME-IG',
              title: 'Invictus Gaming wins',
              yes_sub_title: 'Invictus Gaming',
              yes_ask_dollars: '0.5400',
            },
            {
              ticker: 'GAME-TES',
              title: 'Top Esports wins',
              yes_sub_title: 'Top Esports',
              yes_ask_dollars: '0.4700',
            },
          ],
        },
      });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const r = await resolveKalshi('https://kalshi.com/markets/kxlolgame/lol/game-tes', request);
  assert.deepEqual(
    r.markets.map((m: any) => m.ticker),
    ['GAME-IG', 'GAME-TES'],
  );
  assert.equal(r.selected, 'GAME-TES');
  assert.equal(r.markets[0].yesAsk, '0.5400');
  assert.equal(r.markets[1].yesLabel, 'Top Esports');
});
test('Kalshi combo markets without a resting book are valued from their legs', async () => {
  const { kalshiQuote } = await import('../server/pricing.ts');
  const markets: Record<string, any> = {
    COMBO: {
      status: 'active',
      result: '',
      yes_bid_dollars: '0.0000',
      yes_bid_size_fp: '0.00',
      no_bid_dollars: '0.0000',
      no_bid_size_fp: '0.00',
      mve_selected_legs: [
        { market_ticker: 'A', side: 'yes' },
        { market_ticker: 'B', side: 'yes' },
        { market_ticker: 'C', side: 'no' },
      ],
    },
    A: { status: 'finalized', result: 'yes' },
    B: { status: 'finalized', result: 'yes' },
    C: { status: 'active', result: '', no_bid_dollars: '0.8900', no_ask_dollars: '0.9000' },
  };
  const request = (async (url: any) =>
    Response.json({
      market: markets[decodeURIComponent(String(url).split('/').pop()!)],
    })) as typeof fetch;
  const inst = (outcome: string) =>
    ({
      id: 'k',
      kind: 'prediction',
      label: 'COMBO',
      outcome,
      currency: 'USD',
      provider: 'kalshi',
      multiplier: '1',
      providerId: 'COMBO',
    }) as any;
  assert.deepEqual(await kalshiQuote(inst('yes'), request), {
    price: '0.8900',
    source: 'Kalshi combo legs (bid)',
  });
  assert.deepEqual(await kalshiQuote(inst('no'), request), {
    price: '0.1000',
    source: 'Kalshi combo legs (bid)',
  });
  markets.B.result = 'no';
  assert.equal((await kalshiQuote(inst('yes'), request)).price, '0.0000');
  markets.COMBO.yes_bid_size_fp = '5.00';
  markets.COMBO.yes_bid_dollars = '0.4000';
  assert.deepEqual(await kalshiQuote(inst('yes'), request), {
    price: '0.4000',
    source: 'Kalshi outcome bid',
  });
  markets.COMBO.status = 'finalized';
  markets.COMBO.result = 'yes';
  assert.deepEqual(await kalshiQuote(inst('yes'), request), {
    price: '1',
    source: 'Kalshi settlement',
  });
});
test('Kalshi links are rejected as manually priced items but allowed in notes and Kalshi contracts', async () => {
  const { eventSchema } = await import('../server/ledger.ts');
  const trade = (instrument: any, note = '') =>
    eventSchema.safeParse({
      type: 'trade',
      instrument,
      quantity: '78.55',
      price: '0.636',
      platform: 'Kalshi',
      executedAt: '2026-11-14T19:44:00.000Z',
      note,
    });
  const link = 'HTTPS://KALSHI.COM/MARKETS/KXLOLGAME/WORLDS-FINAL/KXLOLGAME-26NOV141400GENBL';
  for (const extra of [{ kind: 'custom' }, { kind: 'prediction', outcome: 'yes' }]) {
    const r = trade({ id: 'x:' + link, label: link, provider: 'manual', ...extra });
    assert.equal(r.success, false);
    assert.match(r.error!.issues[0].message, /Kalshi link/);
  }
  const note = 'https://kalshi.com/markets/kxlolgame';
  assert.ok(
    trade({ id: 'custom:manual:HOUSE', label: 'HOUSE', kind: 'custom', provider: 'manual' }, note)
      .success,
  );
  assert.ok(
    trade(
      {
        id: 'kalshi:GAME-GEN:yes',
        label: 'GAME-GEN',
        kind: 'prediction',
        outcome: 'yes',
        provider: 'kalshi',
        providerId: 'GAME-GEN',
      },
      note,
    ).success,
  );
});
test('A finished game is never priced at the empty $0 book while Kalshi settles it', async () => {
  const { kalshiQuote } = await import('../server/pricing.ts');
  const inst = (outcome: string) =>
    ({
      id: 'k',
      kind: 'prediction',
      label: 'G',
      outcome,
      currency: 'USD',
      provider: 'kalshi',
      multiplier: '1',
      providerId: 'G',
    }) as any;
  const market = (m: any) =>
    (async () =>
      Response.json({
        market: { yes_bid_dollars: '0.0000', no_bid_dollars: '0.0000', result: '', ...m },
      })) as unknown as typeof fetch;
  await assert.rejects(kalshiQuote(inst('yes'), market({ status: 'closed' })), /awaiting result/);
  assert.equal(
    (await kalshiQuote(inst('yes'), market({ status: 'determined', result: 'yes' }))).price,
    '1',
  );
  assert.equal(
    (await kalshiQuote(inst('no'), market({ status: 'determined', result: 'yes' }))).price,
    '0',
  );
  assert.equal((await kalshiQuote(inst('yes'), market({ status: 'active' }))).price, '0.0000');
  assert.deepEqual(
    await kalshiQuote(
      inst('no'),
      market({ status: 'finalized', result: 'scalar', settlement_value_dollars: '0.4000' }),
    ),
    { price: '0.6', source: 'Kalshi settlement' },
  );
  const combo = (async (url: any) =>
    Response.json({
      market: String(url).endsWith('/G')
        ? {
            status: 'active',
            yes_bid_dollars: '0',
            yes_bid_size_fp: '0',
            mve_selected_legs: [{ market_ticker: 'L', side: 'yes' }],
          }
        : { status: 'closed', result: '', yes_bid_dollars: '0', yes_ask_dollars: '1' },
    })) as unknown as typeof fetch;
  await assert.rejects(kalshiQuote(inst('yes'), combo), /leg closed/);
});
test('App share links and ticker pages resolve; other pages and hosts do not', () => {
  for (const link of [
    'https://kalshi.com/s/m/KXNFLGAME-26DEC25GBCHI?r=7c7nmjl6',
    'kalshi.com/s/m/kxnflgame-26dec25gbchi',
    'https://kalshi.com/events/KXNFLGAME-26DEC25GBCHI',
  ])
    assert.equal(kalshiTicker(link), 'KXNFLGAME-26DEC25GBCHI');
  for (const link of [
    'https://kalshi.com/s/m',
    'https://kalshi.com/s/m/a/b',
    'https://kalshi.com/portfolio/history',
    'kalshi.com.evil.com/s/m/A',
  ])
    assert.throws(() => kalshiTicker(link));
});
