import { clearKalshiSearchCache } from '../server/kalshi-search.ts';
import type { ExtractedLeg, ExtractedTrade } from '../server/screenshot-ai.ts';
import { matchKalshiLegs } from '../server/screenshot-matcher.ts';

/** What the AI returns for one bet; a side comes with its printed words. */
export const leg = (over: Partial<ExtractedLeg>): ExtractedLeg => ({
  exactWording: null,
  game: null,
  teamsOrPlayer: [],
  pickedTeamOrPlayer: null,
  league: null,
  market: null,
  stat: null,
  period: null,
  line: null,
  overUnder: null,
  side: null,
  sideWords: over.side ? `Buy ${over.side}` : null,
  eventDate: null,
  symbol: null,
  ...over,
});

/** What the AI returns for a filled trade when it read nothing but the given fields. */
export const trade = (over: Partial<ExtractedTrade>): ExtractedTrade => ({
  ...leg(over),
  app: 'DraftKings',
  action: 'buy',
  type: 'sports_bet',
  optionExpiry: null,
  optionStrike: null,
  optionType: null,
  stake: null,
  odds: null,
  payout: null,
  toWin: null,
  quantity: null,
  filledQuantity: null,
  price: null,
  priceLabel: null,
  limitPrice: null,
  currentPrice: null,
  cashOut: null,
  fee: null,
  time: '2027-01-01T12:00:00Z',
  status: 'open',
  statusWords: 'Filled',
  bonusBet: false,
  legs: [],
  ...over,
});

/** Matches one bet; a YES or NO side makes it an event contract. */
export const matchLeg = async (
  over: Partial<ExtractedLeg>,
  deps: Parameters<typeof matchKalshiLegs>[1],
) => (await matchKalshiLegs([{ leg: leg(over), isContract: !!over.side }], deps))[0];

/** A contract as Kalshi's API returns it. */
export const mkMkt = (
  ev: string,
  t: string,
  title: string,
  f: number | null,
  custom: any = null,
) => ({
  ticker: `${ev}-${t}`,
  event_ticker: ev,
  title,
  yes_sub_title: title,
  status: 'active',
  result: '',
  strike_type: f === null ? 'structured' : 'greater',
  floor_strike: f,
  custom_strike: custom,
  yes_bid_dollars: '0.50',
  yes_ask_dollars: '0.50',
  no_bid_dollars: '0.50',
  no_ask_dollars: '0.50',
});

/** A fake Kalshi with these games and contracts, and an AI that always picks `ai`. */
export const mkAiWorld = (games: any, events: any, ai: any) => {
  clearKalshiSearchCache();
  const request = (async (u: any) => {
    const url = new URL(String(u));
    if (url.hostname === 'ai.local')
      return Response.json({
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [
              { type: 'output_text', text: JSON.stringify({ picks: [{ id: '0', ...ai }] }) },
            ],
          },
        ],
      });
    const s = url.searchParams.get('series_ticker');
    if (url.pathname.endsWith('/events') && s) {
      const list = (games[s] ?? []).map((g: any) =>
        Array.isArray(g) ? { event_ticker: g[0], title: g[1], sub_title: g[2] ?? '' } : g,
      );
      return Response.json({ events: list });
    }
    const id = decodeURIComponent(url.pathname.split('/').pop()!);
    if (events[id])
      return Response.json({
        event: { title: id, series_ticker: id.split('-')[0] },
        markets: events[id],
      });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return {
    kalshiApiUrl: 'http://k/v2',
    kalshiSearchUrl: '',
    request,
    openai: { apiKey: 'x', apiUrl: 'http://ai.local/r', request },
  };
};
