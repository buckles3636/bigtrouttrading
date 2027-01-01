import Decimal from 'decimal.js';
import type { KalshiLeg } from '../shared/instruments.ts';
import { config } from './config.ts';

const ENDED_STATUSES = new Set([
  'closed',
  'determined',
  'disputed',
  'amended',
  'settled',
  'finalized',
]);

export function kalshiMarketEnded(m: any) {
  return ENDED_STATUSES.has(m?.status) || ['yes', 'no', 'scalar'].includes(String(m?.result ?? ''));
}

export function kalshiTicker(input: string) {
  return kalshiLink(input).ticker;
}
// Returns the last path segment (market/event ticker) and, for full links, the series segment after /markets/.
function kalshiLink(input: string): { ticker: string; series?: string } {
  const value = input.trim();
  if (/^[A-Za-z0-9_-]{1,140}$/.test(value))
    return { ticker: value.toUpperCase(), series: value.toUpperCase() };
  let url: URL;
  try {
    url = new URL(/^(www\.)?kalshi\.com\//i.test(value) ? 'https://' + value : value);
  } catch {
    throw new Error('Paste a full Kalshi market link or contract ticker');
  }
  if (
    url.protocol !== 'https:' ||
    !['kalshi.com', 'www.kalshi.com'].includes(url.hostname) ||
    url.port ||
    url.username ||
    url.password
  )
    throw new Error('Use a https://kalshi.com link');
  const parts = url.pathname.split('/').filter(Boolean);
  // App share links are kalshi.com/s/m/<ticker>; other pages count only when they end in something that looks like a ticker.
  const short = parts[0] === 's' && parts.length === 3,
    page = /^KX[A-Z0-9]+(-[A-Z0-9_-]+)?$/i.test(parts.at(-1) ?? '');
  if (!short && !page && (parts[0] !== 'markets' || parts.length < 2))
    throw new Error('Open the market on Kalshi and copy its full link');
  const ticker = parts.at(-1)!;
  if (!/^[A-Za-z0-9_-]{1,140}$/.test(ticker))
    throw new Error('This Kalshi link does not contain a valid market identifier');
  if (parts[0] !== 'markets')
    return {
      ticker: ticker.toUpperCase(),
      series:
        ticker.toUpperCase().split('-')[0] === ticker.toUpperCase()
          ? ticker.toUpperCase()
          : undefined,
    };
  const series = /^[A-Za-z0-9_-]{1,140}$/.test(parts[1]) ? parts[1].toUpperCase() : undefined;
  return { ticker: ticker.toUpperCase(), series };
}
export async function resolveKalshi(input: string, request: typeof fetch = fetch) {
  const { ticker, series } = kalshiLink(input);
  async function get(path: string) {
    const r = await request(`${config.kalshiApiUrl}/${path}`, {
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('Kalshi is unavailable. Try again shortly.');
    return r.json() as Promise<any>;
  }
  const direct = await get('markets/' + encodeURIComponent(ticker));
  // A link to one contract still lists every contract in its event, so the other side/team is visible too.
  const eventTicker =
    direct?.market?.event_ticker && /^[A-Za-z0-9_-]{1,140}$/.test(direct.market.event_ticker)
      ? direct.market.event_ticker
      : ticker;
  const event = await get(
    'events/' + encodeURIComponent(eventTicker) + '?with_nested_markets=true',
  );
  let markets: any[] = [...(event?.markets ?? []), ...(event?.event?.markets ?? [])];
  if (direct?.market && !markets.some((m: any) => m?.ticker === direct.market.ticker))
    markets.unshift(direct.market);
  // Series links (kalshi.com/markets/<series>/<slug>) end in a page slug, not a ticker: list the series' open contracts.
  if (!markets.length && series) {
    const list = await get(
      'events?series_ticker=' +
        encodeURIComponent(series) +
        '&status=open&with_nested_markets=true&limit=200',
    );
    markets = (list?.events ?? [])
      .flatMap((e: any) => e?.markets ?? [])
      .filter((m: any) => !m?.status || ['active', 'open', 'initialized'].includes(m.status))
      .slice(0, 300);
  }
  const unique = [...new Map(markets.map((m: any) => [m.ticker, m])).values()] as any[];
  const price = (v: any) =>
    typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)
      ? v
      : typeof v === 'number' && Number.isFinite(v) && v >= 0
        ? String(v)
        : null;
  const text = (v: any) => (typeof v === 'string' ? v.slice(0, 200) : '');
  const choices = unique
    .filter((m: any) => /^[A-Za-z0-9_-]{1,140}$/.test(m.ticker))
    .map((m: any) => ({
      ticker: m.ticker.toUpperCase(),
      label: [m.title, m.yes_sub_title || m.subtitle].filter(Boolean).join(' — '),
      title: text(m.title),
      yesLabel: text(m.yes_sub_title || m.subtitle || m.title),
      noLabel: text(m.no_sub_title),
      status: text(m.status),
      yesBid: price(m.yes_bid_dollars),
      yesAsk: price(m.yes_ask_dollars),
      noBid: price(m.no_bid_dollars),
      noAsk: price(m.no_ask_dollars),
      last: price(m.last_price_dollars),
    }));
  if (!choices.length)
    throw new Error(
      'No contracts found. Copy the full event link from Kalshi or enter the exact contract ticker.',
    );
  return {
    markets: choices,
    selected: direct?.market?.ticker ? String(direct.market.ticker).toUpperCase() : null,
  };
}

function isKalshiCombo(m: any) {
  return (
    (Array.isArray(m?.mve_selected_legs) && m.mve_selected_legs.length > 0) ||
    /^KXMVE/i.test(String(m?.ticker ?? '')) ||
    !!m?.mve_collection_ticker
  );
}

const isHalfPoint = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && new Decimal(v).abs().mod(1).eq(0.5);

/** Verifies every leg (and tie contract) exists on Kalshi, is undecided, not a combo, and ties belong to the line. */
export async function validateKalshiLegs(
  legs: readonly KalshiLeg[],
  request: typeof fetch = fetch,
) {
  const tickers = [
    ...new Set(legs.flatMap((l) => (l.tie ? [l.ticker, l.tie.ticker] : [l.ticker]))),
  ];
  const fetched = new Map<string, any>();
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, tickers.length) }, async () => {
      while (next < tickers.length) {
        const ticker = tickers[next++];
        const r = await request(`${config.kalshiApiUrl}/markets/${encodeURIComponent(ticker)}`, {
          signal: AbortSignal.timeout(10000),
          redirect: 'error',
        });
        if (r.status === 404) throw new Error(`Kalshi contract not found: ${ticker}`);
        if (!r.ok) throw new Error('Could not verify contracts on Kalshi. Try again shortly.');
        const body = (await r.json()) as any;
        if (!body?.market?.ticker) throw new Error(`Kalshi contract not found: ${ticker}`);
        fetched.set(ticker, body.market);
      }
    }),
  );
  for (const leg of legs) {
    const main = fetched.get(leg.ticker);
    if (!main) throw new Error(`Kalshi contract not found: ${leg.ticker}`);
    if (isKalshiCombo(main))
      throw new Error(`Kalshi combo market cannot be used as a leg: ${leg.ticker}`);
    if (kalshiMarketEnded(main))
      throw new Error(`Contract ${leg.ticker} is already closed or decided`);
    if (leg.tie) {
      const tie = fetched.get(leg.tie.ticker);
      if (!tie) throw new Error(`Kalshi tie contract not found: ${leg.tie.ticker}`);
      if (isKalshiCombo(tie))
        throw new Error(`Kalshi combo market cannot be used as a tie: ${leg.tie.ticker}`);
      if (kalshiMarketEnded(tie))
        throw new Error(`Tie contract ${leg.tie.ticker} is already closed or decided`);
      if (
        typeof main.event_ticker !== 'string' ||
        !main.event_ticker ||
        main.event_ticker !== tie.event_ticker
      )
        throw new Error('Tie contract must belong to the same Kalshi event as the main contract');
      if (JSON.stringify(main.custom_strike ?? null) !== JSON.stringify(tie.custom_strike ?? null))
        throw new Error('Tie contract must cover the same team or player as the main contract');
      if (main.strike_type !== 'greater' || tie.strike_type !== 'greater')
        throw new Error('Tie contract only applies to greater-than line markets');
      if (!isHalfPoint(main.floor_strike) || !isHalfPoint(tie.floor_strike))
        throw new Error('Tie contract requires half-point thresholds on both contracts');
      const diff =
        leg.outcome === 'yes'
          ? new Decimal(main.floor_strike).minus(tie.floor_strike)
          : new Decimal(tie.floor_strike).minus(main.floor_strike);
      if (!diff.eq(1))
        throw new Error(
          'Tie contract must sit one point beside the main line in the bet direction',
        );
    }
  }
}
