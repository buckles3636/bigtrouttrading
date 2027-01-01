import { config } from './config.ts';
import type { Event, Instrument } from './ledger.ts';
// Readable names for Kalshi contracts, applied only to what the site displays. Recorded trades keep their ticker.
// Names don't change once a market exists, so they are held in memory and re-read after a restart.
const RETRY = 5 * 60000,
  LIMIT = 2000;
type Name = { bet: string; event: string };
const names = new Map<string, Name>(),
  retryAt = new Map<string, number>();
let running: Promise<void> | null = null;
const clean = (v: unknown) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
// Combo titles look like "yes Gen.G,yes T1,no Over 4.5 games".
export function describeBet(market: any, event: any): Name | null {
  const title = clean(market?.title);
  if (!title) return null;
  if (
    (Array.isArray(market.mve_selected_legs) && market.mve_selected_legs.length) ||
    /^(yes|no) .+,(yes|no) /i.test(title)
  )
    return {
      bet:
        'Combo: ' +
        title
          .split(/,(?=(?:yes|no) )/i)
          .map((x) => x.trim().replace(/^yes /i, '').replace(/^no /i, 'NOT '))
          .join(' + '),
      event: '',
    };
  return { bet: title.replace(/^will\b/i, 'Will'), event: clean(event?.title) };
}
export function betLabel(
  i: Pick<Instrument, 'provider' | 'providerId' | 'outcome' | 'label' | 'legs'>,
) {
  if (i.provider !== 'kalshi') return i.label;
  if (i.legs?.length) {
    // Keep readable recorded labels when every leg already carries its own bet text.
    if (i.legs.every((l) => l.bet) && !/^LEGS-[a-f0-9]+$/i.test(i.label)) return i.label;
    const parts = i.legs.map((l) => {
      if (l.bet) return l.bet;
      const n = names.get(l.ticker);
      if (!n) return l.outcome === 'no' ? `NOT ${l.ticker}` : l.ticker;
      return `${l.outcome === 'no' ? 'NOT ' : ''}${n.bet}`;
    });
    const raw = parts.length === 1 ? parts[0] : `Parlay: ${parts.join(' + ')}`;
    return raw.length > 200 ? raw.slice(0, 197) + '...' : raw;
  }
  const n = names.get(i.providerId);
  if (!n) return i.label;
  return `${i.outcome === 'no' ? 'NO: ' : ''}${n.bet}${n.event && n.event !== n.bet ? ` (${n.event})` : ''}`;
}
export function withBetNames<T extends Event>(events: T[]): T[] {
  return events.map((e) => {
    if (e.data.type !== 'trade' || e.data.instrument.provider !== 'kalshi') return e;
    const next = betLabel(e.data.instrument);
    return next !== e.data.instrument.label
      ? {
          ...e,
          data: {
            ...e.data,
            instrument: { ...e.data.instrument, label: next },
          },
        }
      : e;
  });
}
// Runs in the background: pages show the ticker until a name arrives and never wait for Kalshi.
export function loadBetNames(events: Event[], request: typeof fetch = fetch, now = Date.now()) {
  if (running) return running;
  const wanted = [
    ...new Set(
      events.flatMap((e) => {
        if (e.data.type !== 'trade' || e.data.instrument.provider !== 'kalshi') return [];
        if (e.data.instrument.legs?.length) return e.data.instrument.legs.map((l) => l.ticker);
        return [e.data.instrument.providerId];
      }),
    ),
  ]
    .filter((t) => !names.has(t) && (retryAt.get(t) ?? 0) <= now)
    .slice(0, LIMIT - names.size);
  if (!wanted.length) return Promise.resolve();
  const get = async (path: string) => {
    const r = await request(`${config.kalshiApiUrl}/${path}`, {
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Kalshi HTTP ${r.status}`);
    return r.json() as Promise<any>;
  };
  const one = async (ticker: string) => {
    const id = encodeURIComponent(ticker);
    retryAt.set(ticker, now + RETRY);
    const market = ((await get('markets/' + id)) ?? (await get('historical/markets/' + id)))
      ?.market;
    const event = market?.event_ticker
      ? (await get('events/' + encodeURIComponent(market.event_ticker)))?.event
      : null;
    const name = describeBet(market, event);
    if (name) {
      names.set(ticker, name);
      retryAt.delete(ticker);
    }
  };
  let next = 0;
  running = Promise.all(
    Array.from({ length: Math.min(3, wanted.length) }, async () => {
      while (next < wanted.length) await one(wanted[next++]).catch(() => {});
    }),
  ).then(() => {
    running = null;
  });
  return running;
}
