// Each player's chance of finishing first, once trading is over and only results are outstanding.
// Worked out from Kalshi's current prices and held in memory; nothing is recorded.
import { betLabel } from './bet-names.ts';
import { config } from './config.ts';
import type { Instrument } from './ledger.ts';
import { parallelLimit } from './pricing.ts';
import type { WinChances } from '../shared/competition.ts';

const REFRESH = 60000,
  // A game that finishes in time can still take a while to be settled.
  GRACE = 3 * 3600000,
  EXACT_LIMIT = 20000;

/** One market a contract depends on. `chance` is that of the market's YES side. */
export type Leg = {
  market: string;
  event: string;
  side: 'yes' | 'no';
  chance: number;
  tie?: { market: string; event: string; side: 'yes' | 'no'; chance: number };
};
/** `paid` is what a YES contract pays once that is known. */
export type Contract = {
  endsAt: number;
  legs: Leg[];
  paid: number | null;
  stakeBack?: number;
  /** True when a leg tied or settled at a fair value so an admin must set the payout. */
  needsAdmin?: boolean;
};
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
  const fair = m.status === 'finalized' ? number(m.settlement_value_dollars) : undefined;
  if (fair !== undefined) return fair;
  const bid = number(m.yes_bid_dollars),
    ask = number(m.yes_ask_dollars);
  // An empty book reads 0 to 1 and says nothing.
  if (bid !== undefined && ask !== undefined && ask >= bid && ask - bid < 1) return (bid + ask) / 2;
  return number(m.last_price_dollars) || 0.5;
}

async function get(path: string, request: typeof fetch) {
  const r = await request(`${config.kalshiApiUrl}/${path}`, {
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
  });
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
/** Loads either a single Kalshi ticker or a leg-based parlay/whole-line instrument. */
export async function loadInstrumentContract(
  instrument: Instrument,
  request: typeof fetch = fetch,
): Promise<Contract> {
  if (!instrument.legs?.length) return loadContract(instrument.providerId, request);
  const market = async (id: string) =>
    (await get('markets/' + encodeURIComponent(id), request)).market;
  const fetched = new Map<string, any>();
  const tickers = [
    ...new Set(instrument.legs.flatMap((l) => (l.tie ? [l.ticker, l.tie.ticker] : [l.ticker]))),
  ];
  await Promise.all(
    tickers.map(async (t) => {
      fetched.set(t, await market(t));
    }),
  );
  const legs: Leg[] = instrument.legs.map((l) => {
    const m = fetched.get(l.ticker);
    const t = l.tie ? fetched.get(l.tie.ticker) : undefined;
    return {
      market: m.ticker,
      event: m.event_ticker,
      side: l.outcome,
      chance: marketChance(m),
      ...(t && l.tie
        ? {
            tie: {
              market: t.ticker,
              event: t.event_ticker,
              side: l.tie.outcome,
              chance: marketChance(t),
            },
          }
        : {}),
    };
  });
  const endsAt = Math.max(
    ...[...fetched.values()].map((m) => Date.parse(m.expected_expiration_time)),
  );
  const stakeBack = instrument.stakeBack ? Number(instrument.stakeBack) : undefined;
  const isFair = (m: any) => {
    const f = m?.status === 'finalized' ? number(m.settlement_value_dollars) : undefined;
    return f !== undefined && f > 0 && f < 1;
  };
  const finalResult = (m: any): 'yes' | 'no' | null =>
    m?.status === 'finalized' && (m.result === 'yes' || m.result === 'no') ? m.result : null;

  let paid: number | null = null;
  let needsAdmin = false;
  const singleTie = instrument.legs.length === 1 ? instrument.legs[0].tie : undefined;
  if (singleTie && stakeBack !== undefined) {
    const l = instrument.legs[0];
    const m = fetched.get(l.ticker);
    const t = fetched.get(singleTie.ticker);
    if (isFair(m) || isFair(t)) needsAdmin = true;
    else if (finalResult(m) === l.outcome) paid = 1;
    else if (finalResult(m) !== null && finalResult(t) !== null)
      paid = finalResult(t) === singleTie.outcome ? stakeBack : 0;
  } else {
    const legStates = instrument.legs.map((l) => {
      const m = fetched.get(l.ticker);
      const t = l.tie ? fetched.get(l.tie.ticker) : undefined;
      const mr = finalResult(m);
      const tr = t ? finalResult(t) : null;
      const fair = isFair(m) || (t ? isFair(t) : false);
      const lost =
        mr !== null && mr !== l.outcome && (!l.tie || (tr !== null && tr !== l.tie.outcome));
      const tied = !!l.tie && mr !== null && mr !== l.outcome && tr === l.tie.outcome;
      const won = mr === l.outcome;
      return { fair, lost, tied, won };
    });
    if (legStates.some((s) => s.lost)) paid = 0;
    else if (legStates.some((s) => s.fair || s.tied)) needsAdmin = true;
    else if (legStates.every((s) => s.won)) paid = 1;
  }
  return {
    endsAt,
    legs,
    paid,
    ...(stakeBack !== undefined ? { stakeBack } : {}),
    ...(needsAdmin ? { needsAdmin: true } : {}),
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
  const tieNeighbors = new Map<string, Set<string>>();
  // Directed containment edges: broader market -> narrower market (narrower YES implies broader YES).
  const narrowerOf = new Map<string, Set<string>>();
  const addMarket = (event: string, market: string, chance: number) => {
    const markets = events.get(event) ?? new Map<string, number>();
    events.set(event, markets.set(market, chance));
  };
  const link = (broader: string, narrower: string) => {
    (tieNeighbors.get(broader) ?? tieNeighbors.set(broader, new Set()).get(broader)!).add(narrower);
    (tieNeighbors.get(narrower) ?? tieNeighbors.set(narrower, new Set()).get(narrower)!).add(
      broader,
    );
    (narrowerOf.get(broader) ?? narrowerOf.set(broader, new Set()).get(broader)!).add(narrower);
  };
  for (const { bets } of contenders)
    for (const { contract } of bets)
      if (contract.paid === null && !contract.needsAdmin)
        for (const leg of contract.legs) {
          addMarket(leg.event, leg.market, leg.chance);
          if (leg.tie) {
            addMarket(leg.tie.event, leg.tie.market, leg.tie.chance);
            // YES (over 3.5, tie over 2.5): tie is broader than main. NO (over 2.5, tie over 3.5): main is broader than tie.
            if (leg.side === 'yes') link(leg.tie.market, leg.market);
            else link(leg.market, leg.tie.market);
          }
        }
  const groups: { chance: number; wins: [string, boolean][] }[][] = [];
  const handled = new Set<string>();
  // Markets coupled by whole-number tie lines form a monotonic chain ordered by line containment (broadest first).
  for (const [start] of tieNeighbors) {
    if (handled.has(start)) continue;
    const component: string[] = [];
    const queue = [start];
    handled.add(start);
    while (queue.length) {
      const m = queue.shift()!;
      component.push(m);
      for (const next of tieNeighbors.get(m) ?? [])
        if (!handled.has(next)) {
          handled.add(next);
          queue.push(next);
        }
    }
    const chanceOf = (m: string) => {
      for (const markets of events.values()) if (markets.has(m)) return markets.get(m)!;
      return 0.5;
    };
    // Topological sort by containment edges (broader -> narrower), breaking ties by chance descending.
    const inDegree = new Map(component.map((m) => [m, 0]));
    for (const u of component)
      for (const v of narrowerOf.get(u) ?? [])
        if (inDegree.has(v)) inDegree.set(v, inDegree.get(v)! + 1);
    const ready = component.filter((m) => inDegree.get(m) === 0);
    const sortedNames: string[] = [];
    while (ready.length) {
      ready.sort((a, b) => chanceOf(b) - chanceOf(a));
      const u = ready.shift()!;
      sortedNames.push(u);
      for (const v of narrowerOf.get(u) ?? []) {
        if (!inDegree.has(v)) continue;
        const d = inDegree.get(v)! - 1;
        inDegree.set(v, d);
        if (d === 0) ready.push(v);
      }
    }
    for (const m of component) if (!sortedNames.includes(m)) sortedNames.push(m);
    // Enforce non-increasing probabilities along the containment chain so crossed mids never invent impossible states.
    const mono = sortedNames.map(chanceOf);
    for (let i = mono.length - 2; i >= 0; i--) mono[i] = Math.max(mono[i], mono[i + 1]);
    const ordered = sortedNames.map((m, i): [string, number] => [m, mono[i]]);
    const outcomes: { chance: number; wins: [string, boolean][] }[] = [];
    outcomes.push({
      chance: Math.max(0, 1 - ordered[0][1]),
      wins: ordered.map(([m]) => [m, false]),
    });
    for (let i = 0; i < ordered.length; i++) {
      const nextChance = i + 1 < ordered.length ? ordered[i + 1][1] : 0;
      outcomes.push({
        chance: Math.max(0, ordered[i][1] - nextChance),
        wins: ordered.map(([m], idx) => [m, idx <= i]),
      });
    }
    groups.push(outcomes);
  }
  for (const [event, markets] of events) {
    const list = [...markets].filter(([m]) => !handled.has(m));
    if (!list.length) continue;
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

function betPayout(contract: Contract, no: boolean, results: Results): number {
  if (contract.paid !== null) return no ? 1 - contract.paid : contract.paid;
  const singleTie = contract.legs.length === 1 ? contract.legs[0].tie : undefined;
  if (singleTie && contract.stakeBack !== undefined) {
    const leg = contract.legs[0];
    const mainWon = results.get(leg.market) === (leg.side === 'yes');
    if (mainWon) return 1;
    const tieWon = results.get(singleTie.market) === (singleTie.side === 'yes');
    return tieWon ? contract.stakeBack : 0;
  }
  let payout = 1;
  for (const l of contract.legs) {
    const mainWon = results.get(l.market) === (l.side === 'yes');
    if (mainWon) continue;
    if (l.tie && results.get(l.tie.market) === (l.tie.side === 'yes')) {
      // A pushed leg drops out of a parlay, scaling payout by that leg's implied chance.
      payout *= l.side === 'yes' ? l.chance : 1 - l.chance;
      continue;
    }
    payout = 0;
    break;
  }
  return no ? 1 - payout : payout;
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
      c.bets.reduce(
        (sum, { quantity, no, contract }) => sum + quantity * betPayout(contract, no, results),
        c.settledProfit,
      ),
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

const openInstruments = (portfolios: Portfolio[]) => {
  const map = new Map<string, Instrument>();
  for (const p of portfolios)
    for (const h of p.holdings)
      if (h.instrument.provider === 'kalshi' && !map.has(h.instrument.providerId))
        map.set(h.instrument.providerId, h.instrument);
  return [...map.values()];
};
/** Runs in the background, like the bet names: a page never waits for Kalshi. */
export function refreshContracts(
  portfolios: Portfolio[],
  request: typeof fetch = fetch,
  now = Date.now(),
) {
  if (running) return running;
  const instruments = openInstruments(portfolios);
  if (now - refreshedAt < REFRESH && instruments.every((i) => contracts.has(i.providerId)))
    return Promise.resolve();
  if (now - refreshedAt < 5000) return Promise.resolve();
  refreshedAt = now;
  running = parallelLimit(instruments, 3, async (instrument) => {
    try {
      const contract = await loadInstrumentContract(instrument, request);
      const eventIds = new Set(
        contract.legs.flatMap((l) => (l.tie ? [l.event, l.tie.event] : [l.event])),
      );
      for (const event of eventIds)
        if (!exclusiveEvents.has(event)) {
          const found = await get('events/' + encodeURIComponent(event), request);
          exclusiveEvents.set(event, found.event?.mutually_exclusive === true);
        }
      contracts.set(instrument.providerId, contract);
    } catch (e) {
      console.error('Result lookup failed', instrument.providerId, (e as Error).message);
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
  if (waiting && openInstruments(portfolios).some((i) => !contracts.has(i.providerId))) return null;
  if (portfolios.some((p) => p.profit === null)) return null;
  const open: WinChances['open'] = [];
  const contenders = portfolios.map((p): Contender => {
    let settledProfit = Number(p.profit);
    const bets: Bet[] = [];
    for (const { instrument: i, quantity, value } of p.holdings) {
      const contract = i.provider === 'kalshi' ? contracts.get(i.providerId) : undefined;
      if (!waiting || !contract || contract.needsAdmin || !countsAtResult(contract, schedule))
        continue;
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
