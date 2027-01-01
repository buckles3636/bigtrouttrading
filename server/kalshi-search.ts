import { config } from './config.ts';
import { kalshiMarketEnded } from './kalshi.ts';
import { parallelLimit } from './pricing.ts';
import type { ExtractedLeg, MarketKind } from './screenshot-ai.ts';

export type KalshiCandidate = {
  ticker: string;
  eventTicker: string;
  eventTitle: string;
  seriesTicker: string;
  title: string;
  yesLabel: string;
  noLabel: string;
  status: string;
  floorStrike: number | null;
  strikeType: string | null;
  customStrike: unknown;
  yesBid: string | null;
  yesAsk: string | null;
  noBid: string | null;
  noAsk: string | null;
  last: string | null;
};

type CacheEntry<T> = { value: T; expiresAt: number };
class BoundedCache<T> {
  private map = new Map<string, CacheEntry<T>>();
  private max: number;
  constructor(max: number) {
    this.max = max;
  }
  get(key: string, now = Date.now()): T | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }
  set(key: string, value: T, ttlMs: number, now = Date.now()) {
    if (this.map.size >= this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, { value, expiresAt: now + ttlMs });
  }
  clear() {
    this.map.clear();
  }
}

const eventMarketsCache = new BoundedCache<KalshiCandidate[]>(250);
const seriesEventsCache = new BoundedCache<
  { eventTicker: string; title: string; subTitle: string }[]
>(120);
const milestoneRelatedCache = new BoundedCache<string[]>(200);
const sportsMilestonesCache = new BoundedCache<
  { title: string; league: string; startDate: string; relatedEvents: string[] }[]
>(4);
const seriesCatalogCache = new BoundedCache<{ ticker: string; title: string; category: string }[]>(
  4,
);

export function clearKalshiSearchCache() {
  eventMarketsCache.clear();
  seriesEventsCache.clear();
  milestoneRelatedCache.clear();
  sportsMilestonesCache.clear();
  seriesCatalogCache.clear();
}

const isKalshiCombo = (m: any) =>
  (Array.isArray(m?.mve_selected_legs) && m.mve_selected_legs.length > 0) ||
  /^KXMVE/i.test(String(m?.ticker ?? '')) ||
  !!m?.mve_collection_ticker;

const priceStr = (v: unknown): string | null =>
  typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)
    ? v
    : typeof v === 'number' && Number.isFinite(v) && v >= 0
      ? String(v)
      : null;

function toCandidate(m: any, eventTitle = '', seriesTicker = ''): KalshiCandidate | null {
  if (!m || typeof m.ticker !== 'string' || !/^[A-Za-z0-9_-]{1,140}$/.test(m.ticker)) return null;
  if (kalshiMarketEnded(m) || isKalshiCombo(m)) return null;
  const ticker = m.ticker.toUpperCase();
  const eventTicker = typeof m.event_ticker === 'string' ? m.event_ticker.toUpperCase() : '';
  return {
    ticker,
    eventTicker,
    eventTitle: String(eventTitle || '').slice(0, 200),
    seriesTicker: String(seriesTicker || eventTicker.split('-')[0] || '').toUpperCase(),
    title: String(m.title || '').slice(0, 200),
    yesLabel: String(m.yes_sub_title || m.subtitle || m.title || '').slice(0, 200),
    noLabel: String(m.no_sub_title || '').slice(0, 200),
    status: String(m.status || ''),
    floorStrike:
      typeof m.floor_strike === 'number' && Number.isFinite(m.floor_strike) ? m.floor_strike : null,
    strikeType: typeof m.strike_type === 'string' ? m.strike_type : null,
    customStrike: m.custom_strike ?? null,
    yesBid: priceStr(m.yes_bid_dollars),
    yesAsk: priceStr(m.yes_ask_dollars),
    noBid: priceStr(m.no_bid_dollars),
    noAsk: priceStr(m.no_ask_dollars),
    last: priceStr(m.last_price_dollars),
  };
}

// Team aliases for major US sports so "Jags", "JAC", and "Jacksonville Jaguars" all match Kalshi titles.
const TEAM_ALIASES: [string, string[]][] = [
  // NFL
  ['arizona', ['ari', 'cardinals', 'cards']],
  ['atlanta', ['atl', 'falcons']],
  ['baltimore', ['bal', 'ravens']],
  ['buffalo', ['buf', 'bills']],
  ['carolina', ['car', 'panthers']],
  ['chicago', ['chi', 'bears', 'bulls', 'blackhawks', 'cubs', 'white sox']],
  ['cincinnati', ['cin', 'bengals', 'reds']],
  ['cleveland', ['cle', 'browns', 'cavaliers', 'cavs', 'guardians']],
  ['dallas', ['dal', 'cowboys', 'mavericks', 'mavs', 'stars']],
  ['denver', ['den', 'broncos', 'nuggets']],
  ['detroit', ['det', 'lions', 'pistons', 'red wings', 'tigers']],
  ['green bay', ['gb', 'packers']],
  ['houston', ['hou', 'texans', 'rockets', 'astros']],
  ['indianapolis', ['ind', 'colts', 'pacers']],
  ['jacksonville', ['jac', 'jax', 'jaguars', 'jags']],
  ['kansas city', ['kc', 'chiefs', 'royals']],
  ['las vegas', ['lv', 'raiders', 'golden knights', 'knights']],
  ['los angeles c', ['lac', 'chargers', 'clippers']],
  ['los angeles r', ['lar', 'rams']],
  ['los angeles l', ['lal', 'lakers']],
  ['los angeles d', ['lad', 'dodgers']],
  ['los angeles', ['la', 'kings', 'angels']],
  ['miami', ['mia', 'dolphins', 'heat', 'marlins']],
  ['minnesota', ['min', 'vikings', 'timberwolves', 'wolves', 'wild', 'twins']],
  ['new england', ['ne', 'patriots', 'pats']],
  ['new orleans', ['no', 'nop', 'saints', 'pelicans']],
  ['new york g', ['nyg', 'giants']],
  ['new york j', ['nyj', 'jets']],
  ['new york', ['ny', 'nyk', 'knicks', 'nets', 'rangers', 'islanders', 'yankees', 'mets']],
  ['philadelphia', ['phi', 'eagles', '76ers', 'sixers', 'flyers', 'phillies']],
  ['pittsburgh', ['pit', 'steelers', 'penguins', 'pirates']],
  ['san francisco', ['sf', '49ers', 'niners']],
  ['seattle', ['sea', 'seahawks', 'kraken', 'mariners']],
  ['tampa bay', ['tb', 'buccaneers', 'bucs', 'lightning', 'rays']],
  ['tennessee', ['ten', 'titans']],
  ['washington', ['was', 'wsh', 'commanders', 'wizards', 'capitals', 'caps', 'nationals']],
  // NBA / NHL extra cities
  ['boston', ['bos', 'celtics', 'bruins', 'red sox']],
  ['brooklyn', ['bkn', 'nets']],
  ['charlotte', ['cha', 'hornets']],
  ['golden state', ['gsw', 'gs', 'warriors']],
  ['memphis', ['mem', 'grizzlies']],
  ['milwaukee', ['mil', 'bucks', 'brewers']],
  ['oklahoma city', ['okc', 'thunder']],
  ['orlando', ['orl', 'magic']],
  ['phoenix', ['phx', 'suns']],
  ['portland', ['por', 'trail blazers', 'blazers']],
  ['sacramento', ['sac', 'kings']],
  ['san antonio', ['sas', 'sa', 'spurs']],
  ['toronto', ['tor', 'raptors', 'maple leafs', 'leafs', 'blue jays']],
  ['utah', ['uta', 'jazz', 'mammoth']],
  ['anaheim', ['ana', 'ducks']],
  ['calgary', ['cgy', 'flames']],
  ['colorado', ['col', 'avalanche', 'rockies']],
  ['columbus', ['cbj', 'blue jackets']],
  ['edmonton', ['edm', 'oilers']],
  ['florida', ['fla', 'panthers']],
  ['montreal', ['mtl', 'canadiens', 'habs']],
  ['nashville', ['nsh', 'predators', 'preds']],
  ['new jersey', ['nj', 'njd', 'devils']],
  ['ottawa', ['ott', 'senators', 'sens']],
  ['san jose', ['sj', 'sjs', 'sharks']],
  ['st. louis', ['stl', 'blues', 'cardinals']],
  ['vancouver', ['van', 'canucks']],
  ['winnipeg', ['wpg', 'jets']],
];

export function normText(s: string) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9.\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function expandTeamTokens(name: string): string[] {
  const n = normText(name);
  if (!n) return [];
  const out = new Set<string>([n]);
  for (const part of n.split(' ')) if (part.length >= 3) out.add(part);
  for (const [city, aliases] of TEAM_ALIASES) {
    if (
      n === city ||
      n.includes(city) ||
      aliases.some((a) => n === a || n.split(' ').includes(a))
    ) {
      out.add(city);
      for (const a of aliases) out.add(a);
    }
  }
  return [...out];
}

export function textMatchesName(haystack: string, name: string): boolean {
  const h = normText(haystack);
  if (!h) return false;
  const n = normText(name);
  if (!n) return false;
  if (h.includes(n)) return true;
  const hWords = new Set(h.split(' '));
  // Check team alias city / abbreviation match (word-bounded to avoid substring collisions like "la" in "play").
  for (const [city, aliases] of TEAM_ALIASES) {
    const nameMatchesGroup =
      n === city ||
      n.includes(city) ||
      aliases.some((a) => (a.includes(' ') ? n.includes(a) : n.split(' ').includes(a)));
    if (!nameMatchesGroup) continue;
    const cityMatchesHaystack =
      h.includes(city) || aliases.some((a) => (a.includes(' ') ? h.includes(a) : hWords.has(a)));
    if (cityMatchesHaystack) return true;
  }
  // For player names or college teams, match last name (length >= 4) or all significant words.
  const words = n.split(' ').filter((w) => w.length >= 3 && !['the', 'state', 'city'].includes(w));
  if (words.length >= 2 && words.every((w) => hWords.has(w))) return true;
  const last = words.at(-1);
  if (last && last.length >= 5 && hWords.has(last)) return true;
  return false;
}

const LEAGUE_PREFIX: Record<string, string> = {
  nfl: 'KXNFL',
  nba: 'KXNBA',
  nhl: 'KXNHL',
  mlb: 'KXMLB',
  ncaamb: 'KXNCAAMB',
  ncaab: 'KXNCAAMB',
  cbb: 'KXNCAAMB',
  ncaawb: 'KXNCAAWB',
  ncaafb: 'KXNCAAFB',
  ncaaf: 'KXNCAAFB',
  cfb: 'KXNCAAFB',
  epl: 'KXEPL',
  ufc: 'KXUFC',
  mls: 'KXMLS',
};

const STAT_SERIES_SUFFIX: [RegExp, string[]][] = [
  [/pass.*y(ar)?d/i, ['PASSYDS']],
  [/rush.*y(ar)?d/i, ['RUSHYDS']],
  [/rec(eiving)?.*y(ar)?d/i, ['RECYDS']],
  [/rec(eption)?s?\b/i, ['REC']],
  [/touchdown|\btd\b/i, ['ANYTD', '2TD', 'FIRSTTD']],
  [/\bpra\b|pts.*reb.*ast/i, ['PRA']],
  [/3-?p(oin)?t|three/i, ['3PT']],
  [/rebound|\breb\b/i, ['REB']],
  [/assist|\bast\b/i, ['AST']],
  [/point|\bpts\b/i, ['PTS']],
  [/shot.*goal|\bsog\b/i, ['SOG']],
  [/goal/i, ['GOAL', 'ANYGOAL']],
  [/strikeout/i, ['SO']],
  [/home\s*run|\bhr\b/i, ['HR']],
  [/hit/i, ['HITS']],
];

function normalizeLeague(league: string | null): string | null {
  if (!league) return null;
  const key = league.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (LEAGUE_PREFIX[key]) return key;
  if (key.includes('nfl') || key.includes('profootball')) return 'nfl';
  if (key.includes('nba')) return 'nba';
  if (key.includes('nhl') || key.includes('hockey')) return 'nhl';
  if (key.includes('mlb') || key.includes('baseball')) return 'mlb';
  if (key.includes('ncaam') || key.includes('mensbasketball') || key.includes('ncaab'))
    return 'ncaamb';
  if (key.includes('ncaaw') || key.includes('womensbasketball')) return 'ncaawb';
  if (key.includes('ncaaf') || key.includes('collegefootball')) return 'ncaafb';
  if (key.includes('premierleague') || key === 'epl') return 'epl';
  if (key.includes('ufc')) return 'ufc';
  return null;
}

function periodPrefix(period: string | null): string {
  if (!period) return '';
  const p = period.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!p || p === 'fullgame' || p === 'game' || p === 'regulation') return '';
  if (p === '1h' || p === '1sthalf' || p === 'firsthalf') return '1H';
  if (p === '2h' || p === '2ndhalf' || p === 'secondhalf') return '2H';
  if (p === '1q' || p === '1stquarter' || p === 'firstquarter') return '1Q';
  if (p === '2q' || p === '2ndquarter') return '2Q';
  if (p === '3q' || p === '3rdquarter') return '3Q';
  if (p === '4q' || p === '4thquarter') return '4Q';
  if (p === '1p' || p === '1stperiod') return '1P';
  return '';
}

function desiredSeriesForGame(
  prefix: string,
  market: MarketKind | null,
  period: string | null,
  stat: string | null,
  exactWording: string | null,
): string[] {
  const per = periodPrefix(period);
  if (market === 'spread') return [per ? `${prefix}${per}SPREAD` : `${prefix}SPREAD`];
  if (market === 'total') return [per ? `${prefix}${per}TOTAL` : `${prefix}TOTAL`];
  if (market === 'team_total') return [`${prefix}TEAMTOTAL`];
  if (market === 'period' && per)
    return [`${prefix}${per}`, `${prefix}${per}SPREAD`, `${prefix}${per}TOTAL`];
  if (market === 'player_stat') {
    const text = `${stat || ''} ${exactWording || ''}`;
    const matched = STAT_SERIES_SUFFIX.filter(([re]) => re.test(text)).flatMap(([, s]) =>
      s.map((x) => `${prefix}${x}`),
    );
    return matched.length
      ? matched
      : [
          `${prefix}PTS`,
          `${prefix}PASSYDS`,
          `${prefix}RECYDS`,
          `${prefix}RUSHYDS`,
          `${prefix}ANYTD`,
        ];
  }
  return [per ? `${prefix}${per}` : `${prefix}GAME`];
}

export type KalshiSearchDeps = {
  kalshiApiUrl?: string;
  kalshiSearchUrl?: string;
  request?: typeof fetch;
};

async function fetchJson(
  url: string,
  request: typeof fetch,
  timeoutMs = 8000,
): Promise<any | null> {
  try {
    const r = await request(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (r.status === 404 || !r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

export async function fetchEventMarkets(
  eventTicker: string,
  deps: KalshiSearchDeps = {},
): Promise<KalshiCandidate[]> {
  const key = eventTicker.toUpperCase();
  const cached = eventMarketsCache.get(key);
  if (cached) return cached;
  const api = (deps.kalshiApiUrl ?? config.kalshiApiUrl).replace(/\/+$/, '');
  const req = deps.request ?? fetch;
  const data = await fetchJson(
    `${api}/events/${encodeURIComponent(key)}?with_nested_markets=true`,
    req,
  );
  if (!data) return [];
  const rawMarkets: any[] = [...(data.markets ?? []), ...(data.event?.markets ?? [])];
  const seen = new Map<string, KalshiCandidate>();
  const eventTitle = data.event?.title ?? '';
  const seriesTicker = data.event?.series_ticker ?? '';
  for (const m of rawMarkets) {
    const c = toCandidate(m, eventTitle, seriesTicker);
    if (c && !seen.has(c.ticker)) seen.set(c.ticker, c);
  }
  const list = [...seen.values()];
  eventMarketsCache.set(key, list, 60_000);
  return list;
}

async function fetchSeriesOpenEvents(
  seriesTicker: string,
  deps: KalshiSearchDeps = {},
): Promise<{ eventTicker: string; title: string; subTitle: string }[]> {
  const key = seriesTicker.toUpperCase();
  const cached = seriesEventsCache.get(key);
  if (cached) return cached;
  const api = (deps.kalshiApiUrl ?? config.kalshiApiUrl).replace(/\/+$/, '');
  const req = deps.request ?? fetch;
  const data = await fetchJson(
    `${api}/events?series_ticker=${encodeURIComponent(key)}&status=open&limit=100`,
    req,
  );
  const events = (data?.events ?? [])
    .filter((e: any) => typeof e?.event_ticker === 'string')
    .map((e: any) => ({
      eventTicker: String(e.event_ticker).toUpperCase(),
      title: String(e.title ?? ''),
      subTitle: String(e.sub_title ?? ''),
    }));
  seriesEventsCache.set(key, events, 180_000);
  return events;
}

async function fetchMilestoneRelatedEvents(
  gameEventTicker: string,
  deps: KalshiSearchDeps = {},
): Promise<string[]> {
  const key = gameEventTicker.toUpperCase();
  const cached = milestoneRelatedCache.get(key);
  if (cached) return cached;
  const api = (deps.kalshiApiUrl ?? config.kalshiApiUrl).replace(/\/+$/, '');
  const req = deps.request ?? fetch;
  const data = await fetchJson(
    `${api}/milestones?related_event_ticker=${encodeURIComponent(key)}&limit=10`,
    req,
  );
  const related = [
    ...new Set<string>(
      (data?.milestones ?? []).flatMap((m: any) =>
        Array.isArray(m?.related_event_tickers)
          ? m.related_event_tickers.map((t: unknown) => String(t).toUpperCase())
          : [],
      ),
    ),
  ];
  milestoneRelatedCache.set(key, related, 300_000);
  return related;
}

async function fetchSportsMilestones(
  deps: KalshiSearchDeps = {},
): Promise<{ title: string; league: string; startDate: string; relatedEvents: string[] }[]> {
  const cached = sportsMilestonesCache.get('sports');
  if (cached) return cached;
  const api = (deps.kalshiApiUrl ?? config.kalshiApiUrl).replace(/\/+$/, '');
  const req = deps.request ?? fetch;
  const since = new Date(Date.now() - 6 * 3600_000).toISOString();
  const data = await fetchJson(
    `${api}/milestones?category=Sports&minimum_start_date=${encodeURIComponent(since)}&limit=100`,
    req,
  );
  const list: { title: string; league: string; startDate: string; relatedEvents: string[] }[] = (
    data?.milestones ?? []
  ).map((m: any) => ({
    title: String(m.title ?? ''),
    league: String(m.details?.league ?? ''),
    startDate: String(m.start_date ?? ''),
    relatedEvents: Array.isArray(m.related_event_tickers)
      ? m.related_event_tickers.map((t: unknown) => String(t).toUpperCase())
      : [],
  }));
  sportsMilestonesCache.set('sports', list, 300_000);
  return list;
}

async function fetchTrimmedSeriesCatalog(
  category: string | null,
  deps: KalshiSearchDeps = {},
): Promise<{ ticker: string; title: string; category: string }[]> {
  const cacheKey = category || 'all';
  const cached = seriesCatalogCache.get(cacheKey);
  if (cached) return cached;
  const api = (deps.kalshiApiUrl ?? config.kalshiApiUrl).replace(/\/+$/, '');
  const req = deps.request ?? fetch;
  const qs = category ? `?category=${encodeURIComponent(category)}` : '';
  const data = await fetchJson(`${api}/series${qs}`, req, 12_000);
  // Keep only ticker, title and category so the 7 MB Sports response stays ~300 KB in memory.
  const list: { ticker: string; title: string; category: string }[] = (data?.series ?? [])
    .filter((s: any) => typeof s?.ticker === 'string' && typeof s?.title === 'string')
    .map((s: any) => ({
      ticker: String(s.ticker).toUpperCase(),
      title: String(s.title).slice(0, 120),
      category: String(s.category ?? '').slice(0, 40),
    }));
  if (list.length) seriesCatalogCache.set(cacheKey, list, 6 * 3600_000);
  return list;
}

async function optionalElectionsSearch(
  query: string,
  deps: KalshiSearchDeps = {},
): Promise<string[]> {
  const searchUrl = deps.kalshiSearchUrl ?? config.kalshiSearchUrl;
  if (!searchUrl || !query.trim()) return [];
  const req = deps.request ?? fetch;
  const data = await fetchJson(`${searchUrl}?query=${encodeURIComponent(query.trim())}`, req, 5000);
  const pages: any[] = data?.current_page ?? data?.series ?? [];
  return [
    ...new Set<string>(
      pages
        .map((p: any) => p?.event_ticker || p?.series_ticker || p?.ticker)
        .filter(
          (t: unknown): t is string => typeof t === 'string' && /^[A-Za-z0-9_-]{2,140}$/.test(t),
        )
        .map((t) => t.toUpperCase()),
    ),
  ].slice(0, 8);
}

const KNOWN_SERIES_HINTS: [RegExp, string[]][] = [
  [/super\s*bowl|nfl\s*champ/i, ['KXSB']],
  [/nba\s*(champ|finals)/i, ['KXNBA']],
  [/stanley\s*cup|nhl\s*champ/i, ['KXNHL']],
  [/world\s*series|mlb\s*champ/i, ['KXMLB']],
  [/fed(eral\s*reserve)?.*(decision|rate|cut|hike|fomc)/i, ['KXFEDDECISION', 'KXFED']],
  [/\bcpi\b|inflation/i, ['KXCPI', 'KXCPIYOY']],
  [/\bgdp\b|recession/i, ['KXGDP', 'KXRECSSNBER']],
  [/bitcoin|\bbtc\b/i, ['KXBTC', 'KXBTCD', 'KXBTCMAXY']],
  [/ethereum|\beth\b/i, ['KXETH', 'KXETHD']],
  [/solana|\bsol\b/i, ['KXSOL', 'KXSOLD']],
  [/president|election|senate|house|governor/i, ['KXPRESPERSON', 'KXPRESPARTY']],
];

function dateCode(isoDate: string | null): string | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const months = [
    'JAN',
    'FEB',
    'MAR',
    'APR',
    'MAY',
    'JUN',
    'JUL',
    'AUG',
    'SEP',
    'OCT',
    'NOV',
    'DEC',
  ];
  const [y, m, d] = isoDate.split('-');
  const mon = months[Number(m) - 1];
  return mon ? `${y.slice(2)}${mon}${d}` : null;
}

/** Finds open, non-combo Kalshi candidate contracts for one extracted bet or parlay leg. */
export async function findKalshiCandidates(
  bet: ExtractedLeg,
  deps: KalshiSearchDeps = {},
): Promise<KalshiCandidate[]> {
  const api = (deps.kalshiApiUrl ?? config.kalshiApiUrl).replace(/\/+$/, '');
  const req = deps.request ?? fetch;
  const found = new Map<string, KalshiCandidate>();
  const add = (list: KalshiCandidate[]) => {
    for (const c of list) if (!found.has(c.ticker)) found.set(c.ticker, c);
  };

  // 1. Direct Kalshi ticker if visible on the screenshot.
  if (bet.symbol && /^KX[A-Z0-9_-]{3,140}$/i.test(bet.symbol.trim())) {
    const ticker = bet.symbol.trim().toUpperCase();
    const direct = await fetchJson(`${api}/markets/${encodeURIComponent(ticker)}`, req);
    if (direct?.market) {
      const evTicker = direct.market.event_ticker;
      if (evTicker) add(await fetchEventMarkets(evTicker, deps));
      const one = toCandidate(direct.market);
      if (one && !found.has(one.ticker)) found.set(one.ticker, one);
      if (found.size) return [...found.values()];
    }
    const asEvent = await fetchEventMarkets(ticker, deps);
    if (asEvent.length) return asEvent;
  }

  // 2. Sports game markets via league game series + derived event tickers / milestones.
  const league = normalizeLeague(bet.league);
  const teams = [
    ...new Set([...bet.teamsOrPlayer, ...(bet.pickedTeamOrPlayer ? [bet.pickedTeamOrPlayer] : [])]),
  ];
  const isGameMarket =
    bet.market === 'winner' ||
    bet.market === 'spread' ||
    bet.market === 'total' ||
    bet.market === 'team_total' ||
    bet.market === 'player_stat' ||
    bet.market === 'period' ||
    (!!league && bet.market !== 'future');

  if (isGameMarket && teams.length) {
    const prefixes = league
      ? [LEAGUE_PREFIX[league]]
      : ['KXNFL', 'KXNBA', 'KXNHL', 'KXMLB', 'KXNCAAMB', 'KXNCAAFB'];
    const wantedDate = dateCode(bet.eventDate);
    const matchedGames: { prefix: string; eventTicker: string; score: number }[] = [];

    await parallelLimit(prefixes, 4, async (prefix) => {
      const gameEvents = await fetchSeriesOpenEvents(`${prefix}GAME`, deps);
      for (const ev of gameEvents) {
        const hay = `${ev.title} ${ev.subTitle} ${ev.eventTicker}`;
        let score = 0;
        for (const t of teams) if (textMatchesName(hay, t)) score += 2;
        if (!score) continue;
        if (wantedDate && ev.eventTicker.includes(wantedDate)) score += 2;
        matchedGames.push({ prefix, eventTicker: ev.eventTicker, score });
      }
    });

    matchedGames.sort((a, b) => b.score - a.score);
    const bestGames = matchedGames.slice(0, 2);

    if (bestGames.length) {
      const eventTickersToFetch = new Set<string>();
      for (const g of bestGames) {
        const suffix = g.eventTicker.includes('-')
          ? g.eventTicker.slice(g.eventTicker.indexOf('-'))
          : '';
        const targetSeries = desiredSeriesForGame(
          g.prefix,
          bet.market,
          bet.period,
          bet.stat,
          bet.exactWording,
        );
        for (const s of targetSeries) if (suffix) eventTickersToFetch.add(`${s}${suffix}`);
        // Also query milestone related_event_tickers to catch series names that differ from the simple prefix.
        const related = await fetchMilestoneRelatedEvents(g.eventTicker, deps);
        for (const rel of related) {
          if (targetSeries.some((s) => rel.startsWith(`${s}-`))) eventTickersToFetch.add(rel);
        }
        if (eventTickersToFetch.size === 0) eventTickersToFetch.add(g.eventTicker);
      }
      await parallelLimit([...eventTickersToFetch].slice(0, 6), 4, async (evTicker) => {
        add(await fetchEventMarkets(evTicker, deps));
      });
      if (found.size) return [...found.values()];
    }

    // Fallback: scan cached Sports milestones (covers soccer, tennis, smaller college leagues).
    const milestones = await fetchSportsMilestones(deps);
    const matchingMilestones = milestones
      .map((m) => {
        let score = 0;
        for (const t of teams) if (textMatchesName(m.title, t)) score += 2;
        if (bet.league && normText(m.league).includes(normText(bet.league))) score += 1;
        return { m, score };
      })
      .filter((x) => x.score >= 2)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    const relEvents = new Set<string>();
    for (const { m } of matchingMilestones) {
      for (const rel of m.relatedEvents) {
        if (
          (bet.market === 'spread' && rel.includes('SPREAD')) ||
          (bet.market === 'total' && rel.includes('TOTAL') && !rel.includes('TEAMTOTAL')) ||
          (bet.market === 'team_total' && rel.includes('TEAMTOTAL')) ||
          ((!bet.market || bet.market === 'winner') && rel.includes('GAME'))
        )
          relEvents.add(rel);
      }
      if (!relEvents.size && m.relatedEvents[0]) relEvents.add(m.relatedEvents[0]);
    }
    await parallelLimit([...relEvents].slice(0, 4), 4, async (ev) => {
      add(await fetchEventMarkets(ev, deps));
    });
    if (found.size) return [...found.values()];
  }

  // 3. Futures, politics, economics, crypto-price, and general prediction markets.
  const queryText = [bet.exactWording, bet.pickedTeamOrPlayer, ...bet.teamsOrPlayer, bet.league]
    .filter(Boolean)
    .join(' ')
    .slice(0, 140);

  const seriesToTry = new Set<string>();
  const eventsToTry = new Set<string>();

  for (const [re, tickers] of KNOWN_SERIES_HINTS) {
    if (re.test(queryText)) for (const t of tickers) seriesToTry.add(t);
  }

  // Optional undocumented search endpoint (extra hint; silently skipped on error/off).
  const searchHits = await optionalElectionsSearch(queryText, deps);
  for (const hit of searchHits) {
    if (hit.includes('-')) eventsToTry.add(hit);
    else seriesToTry.add(hit);
  }

  // Fallback without undocumented search: search trimmed /series catalog by overlapping keywords.
  if (!seriesToTry.size && !eventsToTry.size && queryText) {
    const category =
      bet.market === 'future' || !!league
        ? 'Sports'
        : bet.market === 'politics'
          ? 'Politics'
          : bet.market === 'economics'
            ? 'Economics'
            : bet.market === 'crypto_price'
              ? 'Crypto'
              : null;
    const catalog = await fetchTrimmedSeriesCatalog(category, deps);
    const words = normText(queryText)
      .split(' ')
      .filter(
        (w) => w.length >= 3 && !['will', 'the', 'win', 'over', 'under', 'for', 'and'].includes(w),
      );
    const scored = catalog
      .map((s) => {
        const hay = normText(`${s.title} ${s.ticker}`);
        const hits = words.filter((w) => hay.includes(w)).length;
        return { ticker: s.ticker, hits };
      })
      .filter((x) => x.hits >= Math.min(2, words.length))
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 4);
    for (const s of scored) seriesToTry.add(s.ticker);
  }

  const queryWords = normText(queryText)
    .split(' ')
    .filter(
      (w) => w.length >= 3 && !['will', 'the', 'win', 'over', 'under', 'for', 'and'].includes(w),
    );
  await parallelLimit([...eventsToTry].slice(0, 4), 4, async (ev) => {
    add(await fetchEventMarkets(ev, deps));
  });
  await parallelLimit([...seriesToTry].slice(0, 4), 4, async (series) => {
    const openEvents = await fetchSeriesOpenEvents(series, deps);
    const ranked = [...openEvents].sort((a, b) => {
      const sa = queryWords.filter((w) =>
        normText(`${a.title} ${a.subTitle} ${a.eventTicker}`).includes(w),
      ).length;
      const sb = queryWords.filter((w) =>
        normText(`${b.title} ${b.subTitle} ${b.eventTicker}`).includes(w),
      ).length;
      return sb - sa;
    });
    await parallelLimit(ranked.slice(0, 3), 4, async (ev) =>
      add(await fetchEventMarkets(ev.eventTicker, deps)),
    );
  });

  return [...found.values()];
}
