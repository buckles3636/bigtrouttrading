export function kalshiTicker(input: string) {
  return kalshiLink(input).ticker;
}
// Returns the last path segment (market/event ticker) and, for full links, the series segment after /markets/.
export function kalshiLink(input: string): { ticker: string; series?: string } {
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
    const r = await request('https://external-api.kalshi.com/trade-api/v2/' + path, {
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
