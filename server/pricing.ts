import Decimal from 'decimal.js';
import { calculate, type Event, type Instrument, type Quote } from './ledger.ts';
import type { Terms } from '../shared/competition.ts';
import type { KalshiLeg } from '../shared/instruments.ts';
import { alpacaQuote } from './alpaca.ts';
import { futuresQuote } from './coinbase-futures.ts';
import { config } from './config.ts';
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
const kalshiMarketsUrl = () => `${config.kalshiApiUrl}/markets/`;
const decimal = (v: unknown) =>
  typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : undefined;

type LegMarketState =
  | { state: 'final'; won: boolean; value: number }
  | { state: 'fair'; value: number }
  | { state: 'settling'; won: boolean; value: number }
  | { state: 'awaiting' }
  | { state: 'open'; bid: Decimal };

function readLegMarket(m: any, outcome: 'yes' | 'no'): LegMarketState {
  if (!m || typeof m !== 'object') throw new Error('Invalid Kalshi market answer');
  if (m.status === 'finalized' && (m.result === 'yes' || m.result === 'no')) {
    const won = m.result === outcome;
    return { state: 'final', won, value: won ? 1 : 0 };
  }
  const fair = m.status === 'finalized' ? decimal(m.settlement_value_dollars) : undefined;
  if (fair !== undefined && fair <= 1) {
    const v = Number((outcome === 'no' ? 1 - fair : fair).toFixed(6));
    if (v === 0 || v === 1) return { state: 'final', won: v === 1, value: v };
    return { state: 'fair', value: v };
  }
  if (ended(m)) {
    if (m.result === 'yes' || m.result === 'no') {
      const won = m.result === outcome;
      return { state: 'settling', won, value: won ? 1 : 0 };
    }
    return { state: 'awaiting' };
  }
  const bidStr = outcome === 'no' ? m.no_bid_dollars : m.yes_bid_dollars;
  const bid = decimal(bidStr);
  if (bid === undefined || bid < 0 || bid > 1) throw new Error('Kalshi leg has no valid bid');
  return { state: 'open', bid: new Decimal(bidStr) };
}

async function quoteLegInstrument(
  legs: readonly KalshiLeg[],
  stakeBack: string | undefined,
  request: typeof fetch,
): Promise<{ price: string; source: string }> {
  const getMarket = async (ticker: string) =>
    (await fetchJSON(kalshiMarketsUrl() + encodeURIComponent(ticker), request)).market;

  // Single bet on a whole-number line: main + tie + stakeBack.
  if (legs.length === 1) {
    const leg = legs[0];
    if (!leg.tie || !stakeBack) throw new Error('Single-leg instrument missing tie or stakeBack');
    const sb = new Decimal(stakeBack);
    const main = readLegMarket(await getMarket(leg.ticker), leg.outcome);
    if (main.state === 'final' && main.won) return { price: '1', source: 'Kalshi settlement' };
    if (main.state === 'settling' && main.won)
      return { price: '1', source: 'Kalshi result (settling)' };
    if (main.state === 'fair')
      throw new Error('Kalshi line contract settled at fair value; needs admin review');
    if (main.state === 'awaiting') throw new Error('Kalshi line contract closed, awaiting result');

    const tie = readLegMarket(await getMarket(leg.tie.ticker), leg.tie.outcome);
    if (tie.state === 'fair')
      throw new Error('Kalshi tie contract settled at fair value; needs admin review');
    if (tie.state === 'awaiting') throw new Error('Kalshi tie contract closed, awaiting result');

    if (main.state === 'final' && !main.won) {
      if (tie.state === 'final')
        return { price: tie.won ? sb.toFixed() : '0', source: 'Kalshi settlement' };
      if (tie.state === 'settling')
        return { price: tie.won ? sb.toFixed() : '0', source: 'Kalshi result (settling)' };
      // Once main has lost, only the tie contract's posted result counts; never read an empty book as 0.
      throw new Error('Kalshi tie contract still open, awaiting result');
    }
    if (main.state === 'settling' && !main.won) {
      if (tie.state === 'final' || tie.state === 'settling')
        return { price: tie.won ? sb.toFixed() : '0', source: 'Kalshi result (settling)' };
      throw new Error('Kalshi tie contract still open, awaiting result');
    }
    if (main.state !== 'open') throw new Error('Unexpected Kalshi line state');
    const pMain = main.bid;
    const pTie = tie.state === 'open' ? tie.bid : new Decimal(tie.value);
    const value = Decimal.min(
      1,
      Decimal.max(0, pMain.plus(sb.mul(Decimal.max(0, pTie.minus(pMain))))),
    );
    return { price: value.toDecimalPlaces(12).toFixed(), source: 'Kalshi line legs (bid)' };
  }

  // Parlay (2 to 20 legs): fetch each leg, check definitive loss first, then admin-review cases, then win/live.
  const states: { main: LegMarketState; tie?: LegMarketState }[] = [];
  for (const leg of legs) {
    const main = readLegMarket(await getMarket(leg.ticker), leg.outcome);
    // Any leg without a tie that is finally lost settles the whole parlay to 0 at once.
    if (!leg.tie && main.state === 'final' && !main.won)
      return { price: '0', source: 'Kalshi settlement' };
    let tie: LegMarketState | undefined;
    if (
      leg.tie &&
      !(main.state === 'final' && main.won) &&
      !(main.state === 'settling' && main.won)
    ) {
      tie = readLegMarket(await getMarket(leg.tie.ticker), leg.tie.outcome);
      if (main.state === 'final' && !main.won && tie.state === 'final' && !tie.won)
        return { price: '0', source: 'Kalshi settlement' };
    }
    states.push({ main, tie });
  }

  // If any leg tied on a whole-number line or settled at a fair value between 0 and 1, an admin must settle it.
  for (const { main, tie } of states) {
    if (main.state === 'fair' || tie?.state === 'fair')
      throw new Error('Parlay leg settled at fair value; needs admin review');
    if (
      tie &&
      (main.state === 'final' || main.state === 'settling') &&
      !main.won &&
      (tie.state === 'final' || tie.state === 'settling') &&
      tie.won
    )
      throw new Error('Parlay leg landed on the line (tie); needs admin review');
  }

  // Check if any leg is settling as a definitive loss (before awaiting check).
  for (const { main, tie } of states) {
    if (!tie && main.state === 'settling' && !main.won)
      return { price: '0', source: 'Kalshi result (settling)' };
    if (
      tie &&
      (main.state === 'final' || main.state === 'settling') &&
      !main.won &&
      (tie.state === 'final' || tie.state === 'settling') &&
      !tie.won
    )
      return { price: '0', source: 'Kalshi result (settling)' };
  }

  // Any closed/awaiting leg (or main lost with tie still open) must never read as 0.
  for (const { main, tie } of states) {
    if (main.state === 'awaiting' || tie?.state === 'awaiting')
      throw new Error('Kalshi parlay leg closed, awaiting result');
    if (tie && (main.state === 'final' || main.state === 'settling') && !main.won)
      throw new Error('Kalshi parlay leg tie contract still open');
  }

  if (states.every(({ main }) => main.state === 'final' && main.won))
    return { price: '1', source: 'Kalshi settlement' };
  if (states.every(({ main }) => (main.state === 'final' || main.state === 'settling') && main.won))
    return { price: '1', source: 'Kalshi result (settling)' };

  let product = new Decimal(1);
  for (const { main } of states) {
    if (main.state === 'open') product = product.mul(main.bid);
    else if (main.state === 'final' || main.state === 'settling') product = product.mul(main.value);
  }
  return {
    price: Decimal.min(1, Decimal.max(0, product)).toDecimalPlaces(12).toFixed(),
    source: 'Kalshi parlay legs (bid)',
  };
}

// Combo/parlay (multivariate) markets are quoted by request and never have a resting order book: Kalshi
// reports yes bid 0 / ask 1 with zero size. Value them from their legs instead: a settled leg counts as
// 1/0, an open leg at its own bid for the selected side. YES = product of leg bids; NO = 1 - product of
// leg asks. Both are conservative (what the position could be sold for leg by leg).
export async function kalshiQuote(
  i: Instrument,
  request: typeof fetch = fetch,
): Promise<{ price: string; source: string }> {
  if (i.legs?.length) return quoteLegInstrument(i.legs, i.stakeBack, request);
  const { market: q } = await fetchJSON(
    kalshiMarketsUrl() + encodeURIComponent(i.providerId),
    request,
  );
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
        kalshiMarketsUrl() + encodeURIComponent(leg.market_ticker),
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
