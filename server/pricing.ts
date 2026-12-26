import { calculate, type Event, type Instrument, type Quote } from './ledger.ts';
import type { Terms } from '../shared/competition.ts';
import { alpacaQuote } from './alpaca.ts';
import { futuresQuote } from './coinbase-futures.ts';
/**
 * What still needs a price, each source asked once. With the last recorded quotes, contracts that have
 * settled are left out: their price is final, and the exchange stops listing them.
 */
export function openPriceGroups(all: Event[], terms: Terms, recorded: Record<string, Quote> = {}) {
  const people = new Map<string, Event[]>();
  for (const e of all) {
    const list = people.get(e.userId) || [];
    list.push(e);
    people.set(e.userId, list);
  }
  const groups = new Map<string, { instrument: Instrument; ids: Set<string> }>();
  for (const list of people.values())
    for (const { instrument: i } of calculate(list, terms, recorded).holdings) {
      if (i.provider === 'manual') continue;
      const key = JSON.stringify([
        i.provider,
        i.providerId,
        i.kind === 'option' ? 'option' : 'asset',
        i.outcome || '',
      ]);
      let group = groups.get(key);
      if (!group) {
        group = { instrument: i, ids: new Set() };
        groups.set(key, group);
      }
      group.ids.add(i.id);
    }
  return [...groups.values()];
}
export async function parallelLimit<T>(
  items: T[],
  concurrency: number,
  work: (item: T) => Promise<void>,
) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) await work(items[next++]);
    }),
  );
}
export function sameQuote(a: Quote | undefined, b: Quote) {
  return (
    !!a &&
    a.price === b.price &&
    Date.parse(a.asOf) === Date.parse(b.asOf) &&
    a.source === b.source &&
    a.quality === b.quality
  );
}
async function fetchJSON(url: string, request: typeof fetch = fetch) {
  const response = await request(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (!response.ok) throw new Error(`Market feed HTTP ${response.status}`);
  return response.json() as Promise<any>;
}
export async function marketQuote(i: Instrument): Promise<Quote> {
  if (i.provider === 'alpaca') return alpacaQuote(i);
  if (i.provider === 'coinbase_futures')
    return { ...(await futuresQuote(i.providerId)), quality: 'market' };
  let price: string | undefined,
    source = '';
  if (i.provider === 'coinbase') {
    const q = await fetchJSON(
      `https://api.coinbase.com/api/v3/brokerage/market/products/${encodeURIComponent(i.providerId)}`,
    );
    price = q.price;
    source = 'Coinbase public product (observed price)';
  }
  if (i.provider === 'kalshi') ({ price, source } = await kalshiQuote(i));
  if (!price || !/^\d+(\.\d+)?$/.test(price)) throw new Error('No valid market price');
  return { price, asOf: new Date().toISOString(), source, quality: 'market' };
}
const ended = (m: any) =>
  ['closed', 'determined', 'disputed', 'amended', 'settled', 'finalized'].includes(m.status);
const KALSHI = 'https://external-api.kalshi.com/trade-api/v2/markets/';
const decimal = (v: unknown) =>
  typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : undefined;
// Combo/parlay (multivariate) markets are quoted by request and never have a resting order book: Kalshi
// reports yes bid 0 / ask 1 with zero size. Value them from their legs instead: a settled leg counts as
// 1/0, an open leg at its own bid for the selected side. YES = product of leg bids; NO = 1 - product of
// leg asks. Both are conservative (what the position could be sold for leg by leg).
export async function kalshiQuote(
  i: Instrument,
  request: typeof fetch = fetch,
): Promise<{ price: string; source: string }> {
  const { market: q } = await fetchJSON(KALSHI + encodeURIComponent(i.providerId), request);
  if (q.status === 'finalized' && ['yes', 'no'].includes(q.result))
    return { price: q.result === i.outcome ? '1' : '0', source: 'Kalshi settlement' };
  // Ties and cancelled events settle at a fair price between $0 and $1.
  const fair = q.status === 'finalized' ? decimal(q.settlement_value_dollars) : undefined;
  if (fair !== undefined && fair <= 1)
    return {
      price: String(Number((i.outcome === 'no' ? 1 - fair : fair).toFixed(6))),
      source: 'Kalshi settlement',
    };
  // Between close and final settlement the book is empty, so a winner's bid reads $0. Use the posted result if there is one;
  // otherwise keep the last price (it goes stale) so a finished game can never look like a loss and trigger a rebuy.
  if (ended(q)) {
    if (['yes', 'no'].includes(q.result))
      return { price: q.result === i.outcome ? '1' : '0', source: 'Kalshi result (settling)' };
    throw new Error('Kalshi market closed, awaiting result');
  }
  const no = i.outcome === 'no',
    bid = no ? q.no_bid_dollars : q.yes_bid_dollars,
    bidSize = decimal(no ? q.no_bid_size_fp : q.yes_bid_size_fp);
  const legs = Array.isArray(q.mve_selected_legs) ? q.mve_selected_legs : [];
  if (legs.length && !(bidSize && bidSize > 0)) {
    let low = 1,
      high = 1;
    for (const leg of legs) {
      if (!['yes', 'no'].includes(leg?.side) || typeof leg?.market_ticker !== 'string')
        throw new Error('Unrecognised Kalshi combo leg');
      const { market: m } = await fetchJSON(
        KALSHI + encodeURIComponent(leg.market_ticker),
        request,
      );
      if (['yes', 'no'].includes(m.result)) {
        const v = m.result === leg.side ? 1 : 0;
        low *= v;
        high *= v;
        continue;
      }
      if (ended(m)) throw new Error('Kalshi combo leg closed, awaiting result');
      const b = decimal(leg.side === 'no' ? m.no_bid_dollars : m.yes_bid_dollars),
        a = decimal(leg.side === 'no' ? m.no_ask_dollars : m.yes_ask_dollars);
      if (b === undefined || a === undefined) throw new Error('Kalshi combo leg has no price');
      low *= b;
      high *= a;
    }
    const value = no ? 1 - high : low;
    return { price: Math.min(1, Math.max(0, value)).toFixed(4), source: 'Kalshi combo legs (bid)' };
  }
  if (bid !== undefined && bid !== null)
    return { price: String(bid), source: 'Kalshi outcome bid' };
  throw new Error('No valid market price');
}
