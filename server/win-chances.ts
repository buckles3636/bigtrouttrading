// Each player's chance of finishing first, once trading is over and only results are outstanding.
// Worked out from Kalshi's current prices and held in memory; nothing is recorded.
import { betLabel } from './bet-names.ts';
import { config } from './config.ts';
import type { Instrument } from './ledger.ts';
import { parallelLimit } from './pricing.ts';
import type { WinChances } from '../shared/competition.ts';

const API = 'https://external-api.kalshi.com/trade-api/v2/',
  REFRESH = 60000,
  // A game that finishes in time can still take a while to be settled.
  GRACE = 3 * 3600000,
  EXACT_LIMIT = 20000;

/** One market a contract depends on. `chance` is that of the market's YES side. */
export type Leg = { market: string; event: string; side: 'yes' | 'no'; chance: number };
/** `paid` is what a YES contract pays once that is known. */
export type Contract = { endsAt: number; legs: Leg[]; paid: number | null };
type Schedule = { end: string; resultsUntil: string };

/** The moment after which nothing more is priced or settled. */
export function resultsClose({ end, resultsUntil }: Schedule = config.schedule) {
  const until = Date.parse(resultsUntil);
  return until > Date.parse(end) ? until + GRACE : Date.parse(end);
}

const number = (v: unknown) =>
  typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) && Number(v) <= 1 ? Number(v) : undefined;
export function marketChance(m: any): number {
  if (m.result === 'yes' || m.result === 'no') return m.result === 'yes' ? 1 : 0;
  const bid = number(m.yes_bid_dollars),
    ask = number(m.yes_ask_dollars);
  // An empty book reads 0 to 1 and says nothing.
  if (bid !== undefined && ask !== undefined && ask >= bid && ask - bid < 1) return (bid + ask) / 2;
  return number(m.last_price_dollars) || 0.5;
}

async function get(path: string, request: typeof fetch) {
  const r = await request(API + path, { signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (!r.ok) throw new Error(`Kalshi HTTP ${r.status}`);
  return r.json() as Promise<any>;
}
export async function loadContract(
  ticker: string,
  request: typeof fetch = fetch,
): Promise<Contract> {
  const market = async (id: string) =>
    (await get('markets/' + encodeURIComponent(id), request)).market;
  const m = await market(ticker);
  const combo: any[] = Array.isArray(m.mve_selected_legs) ? m.mve_selected_legs : [];
  const parts = await Promise.all(
    combo.length
      ? combo.map(async (leg) => {
          if (leg?.side !== 'yes' && leg?.side !== 'no')
            throw new Error('Unrecognised Kalshi combo leg');
          return { side: leg.side as 'yes' | 'no', m: await market(leg.market_ticker) };
        })
      : [{ side: 'yes' as const, m }],
  );
  const fair = m.status === 'finalized' ? number(m.settlement_value_dollars) : undefined;
  return {
    // A combo is listed for hours after its last game, so its games decide.
    endsAt: Math.max(...parts.map((p) => Date.parse(p.m.expected_expiration_time))),
    legs: parts.map((p) => ({
      market: p.m.ticker,
      event: p.m.event_ticker,
      side: p.side,
      chance: marketChance(p.m),
    })),
    paid: fair ?? (m.result === 'yes' ? 1 : m.result === 'no' ? 0 : null),
  };
}
/** Whether a bet counts at its result instead of its price at the end. */
export const countsAtResult = (contract: Contract, schedule: Schedule = config.schedule) =>
  Date.parse(schedule.resultsUntil) > Date.parse(schedule.end) &&
  contract.endsAt <= Date.parse(schedule.resultsUntil);

type Bet = { quantity: number; no: boolean; contract: Contract };
export type Contender = { id: string; settledProfit: number; bets: Bet[] };
type Results = Map<string, boolean>;

/** The possible results per event, assuming separate events do not affect each other. */
function resultGroups(contenders: Contender[], exclusive: (event: string) => boolean) {
  const events = new Map<string, Map<string, number>>();
  for (const { bets } of contenders)
    for (const { contract } of bets)
      if (contract.paid === null)
        for (const leg of contract.legs) {
          const markets = events.get(leg.event) ?? new Map<string, number>();
          events.set(leg.event, markets.set(leg.market, leg.chance));
        }
  const groups: { chance: number; wins: [string, boolean][] }[][] = [];
  for (const [event, markets] of events) {
    const list = [...markets];
    if (list.length > 1 && exclusive(event)) {
      // At most one of these can happen.
      const total = Math.max(
        1,
        list.reduce((sum, [, chance]) => sum + chance, 0),
      );
      const only = (winner: string | null) =>
        list.map(([m]): [string, boolean] => [m, m === winner]);
      groups.push([
        ...list.map(([m, chance]) => ({ chance: chance / total, wins: only(m) })),
        {
          chance: Math.max(0, 1 - list.reduce((sum, [, c]) => sum + c / total, 0)),
          wins: only(null),
        },
      ]);
    } else
      for (const [m, chance] of list)
        groups.push([
          { chance, wins: [[m, true]] },
          { chance: 1 - chance, wins: [[m, false]] },
        ]);
  }
  return groups.map((g) => g.filter((o) => o.chance > 1e-9));
}

/** Chance of the highest profit for each contender; a tie is shared. */
export function winChances(
  contenders: Contender[],
  exclusive: (event: string) => boolean = () => false,
) {
  const won = new Map(contenders.map((c) => [c.id, 0]));
  if (!contenders.length) return won;
  const groups = resultGroups(contenders, exclusive);
  const score = (results: Results, weight: number) => {
    const profits = contenders.map((c) =>
      c.bets.reduce((sum, { quantity, no, contract }) => {
        const yes =
          contract.paid ??
          (contract.legs.every((l) => results.get(l.market) === (l.side === 'yes')) ? 1 : 0);
        return sum + quantity * (no ? 1 - yes : yes);
      }, c.settledProfit),
    );
    const best = Math.max(...profits),
      first = contenders.filter((_, i) => best - profits[i] < 0.005);
    for (const { id } of first) won.set(id, won.get(id)! + weight / first.length);
  };
  if (groups.reduce((n, g) => n * g.length, 1) <= EXACT_LIMIT) {
    const walk = (i: number, results: Results, weight: number) => {
      if (i === groups.length) return score(results, weight);
      for (const o of groups[i]) walk(i + 1, new Map([...results, ...o.wins]), weight * o.chance);
    };
    walk(0, new Map(), 1);
    return won;
  }
  // Too many combinations to list: sample them, the same way every time so the numbers do not flicker.
  let seed = 20260929;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  for (let n = 0; n < EXACT_LIMIT; n++) {
    const results: Results = new Map();
    for (const g of groups) {
      let left = random();
      const o = g.find((x) => (left -= x.chance) < 0) ?? g.at(-1)!;
      for (const [m, win] of o.wins) results.set(m, win);
    }
    score(results, 1 / EXACT_LIMIT);
  }
  return won;
}

type Portfolio = {
  id: string;
  profit: string | null;
  holdings: { instrument: Instrument; quantity: string; value: string | null }[];
};
const contracts = new Map<string, Contract>(),
  exclusiveEvents = new Map<string, boolean>();
let refreshedAt = 0,
  running: Promise<void> | null = null;

const openTickers = (portfolios: Portfolio[]) => [
  ...new Set(
    portfolios.flatMap((p) =>
      p.holdings.flatMap((h) =>
        h.instrument.provider === 'kalshi' ? [h.instrument.providerId] : [],
      ),
    ),
  ),
];
/** Runs in the background, like the bet names: a page never waits for Kalshi. */
export function refreshContracts(
  portfolios: Portfolio[],
  request: typeof fetch = fetch,
  now = Date.now(),
) {
  if (running) return running;
  const tickers = openTickers(portfolios);
  if (now - refreshedAt < REFRESH && tickers.every((t) => contracts.has(t)))
    return Promise.resolve();
  if (now - refreshedAt < 5000) return Promise.resolve();
  refreshedAt = now;
  running = parallelLimit(tickers, 3, async (ticker) => {
    try {
      const contract = await loadContract(ticker, request);
      for (const event of new Set(contract.legs.map((l) => l.event)))
        if (!exclusiveEvents.has(event)) {
          const found = await get('events/' + encodeURIComponent(event), request);
          exclusiveEvents.set(event, found.event?.mutually_exclusive === true);
        }
      contracts.set(ticker, contract);
    } catch (e) {
      console.error('Result lookup failed', ticker, (e as Error).message);
    }
  }).finally(() => {
    running = null;
  });
  return running;
}

/** What the site shows after the end, or null while trading is open or the odds are not known yet. */
export function publicChances(
  portfolios: Portfolio[],
  schedule: Schedule = config.schedule,
  now = Date.now(),
): WinChances | null {
  if (now < Date.parse(schedule.end)) return null;
  const waiting = now < resultsClose(schedule);
  if (waiting && openTickers(portfolios).some((t) => !contracts.has(t))) return null;
  if (portfolios.some((p) => p.profit === null)) return null;
  const open: WinChances['open'] = [];
  const contenders = portfolios.map((p): Contender => {
    let settledProfit = Number(p.profit);
    const bets: Bet[] = [];
    for (const { instrument: i, quantity, value } of p.holdings) {
      const contract = i.provider === 'kalshi' ? contracts.get(i.providerId) : undefined;
      if (!waiting || !contract || !countsAtResult(contract, schedule)) continue;
      settledProfit -= Number(value);
      bets.push({ quantity: Number(quantity), no: i.outcome === 'no', contract });
      const yes =
        contract.paid ??
        contract.legs.reduce((all, l) => all * (l.side === 'yes' ? l.chance : 1 - l.chance), 1);
      open.push({
        playerId: p.id,
        label: betLabel(i),
        chance: i.outcome === 'no' ? 1 - yes : yes,
      });
    }
    return { id: p.id, settledProfit, bets };
  });
  const won = winChances(contenders, (event) => exclusiveEvents.get(event) === true);
  const round = (n: number) => Math.round(n * 10000) / 10000;
  return {
    players: portfolios.map((p) => ({ id: p.id, chance: round(won.get(p.id)!) })),
    open: open.map((bet) => ({ ...bet, chance: round(bet.chance) })),
  };
}
