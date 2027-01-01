import { config } from './config.ts';
import { kalshiMarketEnded } from './kalshi.ts';
import { parallelLimit } from './pricing.ts';
import type { ExtractedLeg, MarketKind } from './screenshot-ai.ts';

export type KalshiCandidate = {
  ticker: string;
  eventTicker: string;
  eventTitle: string;
  eventDate: string | null;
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
  ambiguousGame?: boolean;
  warningNote?: string;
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
    eventDate: parseEventDate(eventTicker),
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

export function normText(s: string) {
  return s
    .toLowerCase()
    .replace(/(\d)\.(\d)/g, '$1DECIMAL$2')
    .replace(/[^a-z0-9&\s]/g, ' ')
    .replace(/(\d)DECIMAL(\d)/g, '$1.$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasPhrase(normHay: string, hayWords: ReadonlySet<string>, phrase: string): boolean {
  if (!phrase) return false;
  if (phrase.includes(' ')) return ` ${normHay} `.includes(` ${phrase} `);
  return hayWords.has(phrase);
}

// League-scoped canonical pro teams. Multi-team cities (LA, NY, Chicago) are strictly separated
// so Clippers never match Lakers, Sacramento Kings never match LA Lakers, and Giants never match Jets.
type TeamDef = {
  id: string;
  league: 'nfl' | 'nba' | 'nhl' | 'mlb';
  codes: string[];
  // Full phrases or distinctive names that uniquely identify this team even without city context.
  strong: string[];
  // City/Kalshi display names (only safe within this league when unambiguous).
  city: string[];
};

const TEAMS: TeamDef[] = [
  // NFL
  {
    id: 'nfl:ARI',
    league: 'nfl',
    codes: ['ari'],
    strong: ['arizona cardinals', 'cardinals'],
    city: ['arizona'],
  },
  {
    id: 'nfl:ATL',
    league: 'nfl',
    codes: ['atl'],
    strong: ['atlanta falcons', 'falcons'],
    city: ['atlanta'],
  },
  {
    id: 'nfl:BAL',
    league: 'nfl',
    codes: ['bal'],
    strong: ['baltimore ravens', 'ravens'],
    city: ['baltimore'],
  },
  {
    id: 'nfl:BUF',
    league: 'nfl',
    codes: ['buf'],
    strong: ['buffalo bills', 'bills'],
    city: ['buffalo'],
  },
  {
    id: 'nfl:CAR',
    league: 'nfl',
    codes: ['car'],
    strong: ['carolina panthers', 'panthers'],
    city: ['carolina'],
  },
  {
    id: 'nfl:CHI',
    league: 'nfl',
    codes: ['chi'],
    strong: ['chicago bears', 'bears'],
    city: ['chicago'],
  },
  {
    id: 'nfl:CIN',
    league: 'nfl',
    codes: ['cin'],
    strong: ['cincinnati bengals', 'bengals'],
    city: ['cincinnati'],
  },
  {
    id: 'nfl:CLE',
    league: 'nfl',
    codes: ['cle'],
    strong: ['cleveland browns', 'browns'],
    city: ['cleveland'],
  },
  {
    id: 'nfl:DAL',
    league: 'nfl',
    codes: ['dal'],
    strong: ['dallas cowboys', 'cowboys'],
    city: ['dallas'],
  },
  {
    id: 'nfl:DEN',
    league: 'nfl',
    codes: ['den'],
    strong: ['denver broncos', 'broncos'],
    city: ['denver'],
  },
  {
    id: 'nfl:DET',
    league: 'nfl',
    codes: ['det'],
    strong: ['detroit lions', 'lions'],
    city: ['detroit'],
  },
  {
    id: 'nfl:GB',
    league: 'nfl',
    codes: ['gb'],
    strong: ['green bay packers', 'packers'],
    city: ['green bay'],
  },
  {
    id: 'nfl:HOU',
    league: 'nfl',
    codes: ['hou'],
    strong: ['houston texans', 'texans'],
    city: ['houston'],
  },
  {
    id: 'nfl:IND',
    league: 'nfl',
    codes: ['ind'],
    strong: ['indianapolis colts', 'colts'],
    city: ['indianapolis'],
  },
  {
    id: 'nfl:JAC',
    league: 'nfl',
    codes: ['jac', 'jax'],
    strong: ['jacksonville jaguars', 'jaguars', 'jags'],
    city: ['jacksonville'],
  },
  {
    id: 'nfl:KC',
    league: 'nfl',
    codes: ['kc'],
    strong: ['kansas city chiefs', 'chiefs'],
    city: ['kansas city'],
  },
  {
    id: 'nfl:LV',
    league: 'nfl',
    codes: ['lv'],
    strong: ['las vegas raiders', 'raiders'],
    city: ['las vegas'],
  },
  {
    id: 'nfl:LAC',
    league: 'nfl',
    codes: ['lac'],
    strong: ['los angeles chargers', 'la chargers', 'chargers', 'los angeles c'],
    city: [],
  },
  {
    id: 'nfl:LAR',
    league: 'nfl',
    codes: ['lar'],
    strong: ['los angeles rams', 'la rams', 'rams', 'los angeles r'],
    city: [],
  },
  {
    id: 'nfl:MIA',
    league: 'nfl',
    codes: ['mia'],
    strong: ['miami dolphins', 'dolphins'],
    city: ['miami'],
  },
  {
    id: 'nfl:MIN',
    league: 'nfl',
    codes: ['min'],
    strong: ['minnesota vikings', 'vikings'],
    city: ['minnesota'],
  },
  {
    id: 'nfl:NE',
    league: 'nfl',
    codes: ['ne'],
    strong: ['new england patriots', 'patriots', 'pats'],
    city: ['new england'],
  },
  {
    id: 'nfl:NO',
    league: 'nfl',
    codes: ['no'],
    strong: ['new orleans saints', 'saints'],
    city: ['new orleans'],
  },
  {
    id: 'nfl:NYG',
    league: 'nfl',
    codes: ['nyg'],
    strong: ['new york giants', 'ny giants', 'giants', 'new york g'],
    city: [],
  },
  {
    id: 'nfl:NYJ',
    league: 'nfl',
    codes: ['nyj'],
    strong: ['new york jets', 'ny jets', 'jets', 'new york j'],
    city: [],
  },
  {
    id: 'nfl:PHI',
    league: 'nfl',
    codes: ['phi'],
    strong: ['philadelphia eagles', 'eagles'],
    city: ['philadelphia'],
  },
  {
    id: 'nfl:PIT',
    league: 'nfl',
    codes: ['pit'],
    strong: ['pittsburgh steelers', 'steelers'],
    city: ['pittsburgh'],
  },
  {
    id: 'nfl:SF',
    league: 'nfl',
    codes: ['sf'],
    strong: ['san francisco 49ers', '49ers', 'niners'],
    city: ['san francisco'],
  },
  {
    id: 'nfl:SEA',
    league: 'nfl',
    codes: ['sea'],
    strong: ['seattle seahawks', 'seahawks'],
    city: ['seattle'],
  },
  {
    id: 'nfl:TB',
    league: 'nfl',
    codes: ['tb'],
    strong: ['tampa bay buccaneers', 'buccaneers', 'bucs'],
    city: ['tampa bay'],
  },
  {
    id: 'nfl:TEN',
    league: 'nfl',
    codes: ['ten'],
    strong: ['tennessee titans', 'titans'],
    city: ['tennessee'],
  },
  {
    id: 'nfl:WAS',
    league: 'nfl',
    codes: ['was', 'wsh'],
    strong: ['washington commanders', 'commanders'],
    city: ['washington'],
  },
  // NBA
  {
    id: 'nba:ATL',
    league: 'nba',
    codes: ['atl'],
    strong: ['atlanta hawks', 'hawks'],
    city: ['atlanta'],
  },
  {
    id: 'nba:BOS',
    league: 'nba',
    codes: ['bos'],
    strong: ['boston celtics', 'celtics'],
    city: ['boston'],
  },
  {
    id: 'nba:BKN',
    league: 'nba',
    codes: ['bkn'],
    strong: ['brooklyn nets', 'nets'],
    city: ['brooklyn'],
  },
  {
    id: 'nba:CHA',
    league: 'nba',
    codes: ['cha'],
    strong: ['charlotte hornets', 'hornets'],
    city: ['charlotte'],
  },
  {
    id: 'nba:CHI',
    league: 'nba',
    codes: ['chi'],
    strong: ['chicago bulls', 'bulls'],
    city: ['chicago'],
  },
  {
    id: 'nba:CLE',
    league: 'nba',
    codes: ['cle'],
    strong: ['cleveland cavaliers', 'cavaliers', 'cavs'],
    city: ['cleveland'],
  },
  {
    id: 'nba:DAL',
    league: 'nba',
    codes: ['dal'],
    strong: ['dallas mavericks', 'mavericks', 'mavs'],
    city: ['dallas'],
  },
  {
    id: 'nba:DEN',
    league: 'nba',
    codes: ['den'],
    strong: ['denver nuggets', 'nuggets'],
    city: ['denver'],
  },
  {
    id: 'nba:DET',
    league: 'nba',
    codes: ['det'],
    strong: ['detroit pistons', 'pistons'],
    city: ['detroit'],
  },
  {
    id: 'nba:GSW',
    league: 'nba',
    codes: ['gsw', 'gs'],
    strong: ['golden state warriors', 'warriors'],
    city: ['golden state'],
  },
  {
    id: 'nba:HOU',
    league: 'nba',
    codes: ['hou'],
    strong: ['houston rockets', 'rockets'],
    city: ['houston'],
  },
  {
    id: 'nba:IND',
    league: 'nba',
    codes: ['ind'],
    strong: ['indiana pacers', 'pacers'],
    city: ['indiana'],
  },
  {
    id: 'nba:LAC',
    league: 'nba',
    codes: ['lac'],
    strong: ['los angeles clippers', 'la clippers', 'clippers', 'los angeles c'],
    city: [],
  },
  {
    id: 'nba:LAL',
    league: 'nba',
    codes: ['lal'],
    strong: ['los angeles lakers', 'la lakers', 'lakers', 'los angeles l'],
    city: [],
  },
  {
    id: 'nba:MEM',
    league: 'nba',
    codes: ['mem'],
    strong: ['memphis grizzlies', 'grizzlies'],
    city: ['memphis'],
  },
  { id: 'nba:MIA', league: 'nba', codes: ['mia'], strong: ['miami heat', 'heat'], city: ['miami'] },
  {
    id: 'nba:MIL',
    league: 'nba',
    codes: ['mil'],
    strong: ['milwaukee bucks', 'bucks'],
    city: ['milwaukee'],
  },
  {
    id: 'nba:MIN',
    league: 'nba',
    codes: ['min'],
    strong: ['minnesota timberwolves', 'timberwolves', 'wolves'],
    city: ['minnesota'],
  },
  {
    id: 'nba:NOP',
    league: 'nba',
    codes: ['nop', 'no'],
    strong: ['new orleans pelicans', 'pelicans'],
    city: ['new orleans'],
  },
  {
    id: 'nba:NYK',
    league: 'nba',
    codes: ['nyk', 'ny'],
    strong: ['new york knicks', 'ny knicks', 'knicks'],
    city: ['new york'],
  },
  {
    id: 'nba:OKC',
    league: 'nba',
    codes: ['okc'],
    strong: ['oklahoma city thunder', 'thunder'],
    city: ['oklahoma city'],
  },
  {
    id: 'nba:ORL',
    league: 'nba',
    codes: ['orl'],
    strong: ['orlando magic', 'magic'],
    city: ['orlando'],
  },
  {
    id: 'nba:PHI',
    league: 'nba',
    codes: ['phi'],
    strong: ['philadelphia 76ers', '76ers', 'sixers'],
    city: ['philadelphia'],
  },
  {
    id: 'nba:PHX',
    league: 'nba',
    codes: ['phx', 'pho'],
    strong: ['phoenix suns', 'suns'],
    city: ['phoenix'],
  },
  {
    id: 'nba:POR',
    league: 'nba',
    codes: ['por'],
    strong: ['portland trail blazers', 'trail blazers', 'blazers'],
    city: ['portland'],
  },
  {
    id: 'nba:SAC',
    league: 'nba',
    codes: ['sac'],
    strong: ['sacramento kings', 'kings'],
    city: ['sacramento'],
  },
  {
    id: 'nba:SAS',
    league: 'nba',
    codes: ['sas', 'sa'],
    strong: ['san antonio spurs', 'spurs'],
    city: ['san antonio'],
  },
  {
    id: 'nba:TOR',
    league: 'nba',
    codes: ['tor'],
    strong: ['toronto raptors', 'raptors'],
    city: ['toronto'],
  },
  { id: 'nba:UTA', league: 'nba', codes: ['uta'], strong: ['utah jazz', 'jazz'], city: ['utah'] },
  {
    id: 'nba:WAS',
    league: 'nba',
    codes: ['was', 'wsh'],
    strong: ['washington wizards', 'wizards'],
    city: ['washington'],
  },
  // NHL
  {
    id: 'nhl:ANA',
    league: 'nhl',
    codes: ['ana'],
    strong: ['anaheim ducks', 'ducks'],
    city: ['anaheim'],
  },
  {
    id: 'nhl:BOS',
    league: 'nhl',
    codes: ['bos'],
    strong: ['boston bruins', 'bruins'],
    city: ['boston'],
  },
  {
    id: 'nhl:BUF',
    league: 'nhl',
    codes: ['buf'],
    strong: ['buffalo sabres', 'sabres'],
    city: ['buffalo'],
  },
  {
    id: 'nhl:CGY',
    league: 'nhl',
    codes: ['cgy'],
    strong: ['calgary flames', 'flames'],
    city: ['calgary'],
  },
  {
    id: 'nhl:CAR',
    league: 'nhl',
    codes: ['car'],
    strong: ['carolina hurricanes', 'hurricanes', 'canes'],
    city: ['carolina'],
  },
  {
    id: 'nhl:CHI',
    league: 'nhl',
    codes: ['chi'],
    strong: ['chicago blackhawks', 'blackhawks'],
    city: ['chicago'],
  },
  {
    id: 'nhl:COL',
    league: 'nhl',
    codes: ['col'],
    strong: ['colorado avalanche', 'avalanche', 'avs'],
    city: ['colorado'],
  },
  {
    id: 'nhl:CBJ',
    league: 'nhl',
    codes: ['cbj', 'clb'],
    strong: ['columbus blue jackets', 'blue jackets'],
    city: ['columbus'],
  },
  {
    id: 'nhl:DAL',
    league: 'nhl',
    codes: ['dal'],
    strong: ['dallas stars', 'stars'],
    city: ['dallas'],
  },
  {
    id: 'nhl:DET',
    league: 'nhl',
    codes: ['det'],
    strong: ['detroit red wings', 'red wings'],
    city: ['detroit'],
  },
  {
    id: 'nhl:EDM',
    league: 'nhl',
    codes: ['edm'],
    strong: ['edmonton oilers', 'oilers'],
    city: ['edmonton'],
  },
  {
    id: 'nhl:FLA',
    league: 'nhl',
    codes: ['fla'],
    strong: ['florida panthers', 'panthers'],
    city: ['florida'],
  },
  {
    id: 'nhl:LAK',
    league: 'nhl',
    codes: ['lak', 'la'],
    strong: ['los angeles kings', 'la kings', 'kings'],
    city: ['los angeles'],
  },
  {
    id: 'nhl:MIN',
    league: 'nhl',
    codes: ['min'],
    strong: ['minnesota wild', 'wild'],
    city: ['minnesota'],
  },
  {
    id: 'nhl:MTL',
    league: 'nhl',
    codes: ['mtl', 'mon'],
    strong: ['montreal canadiens', 'canadiens', 'habs'],
    city: ['montreal'],
  },
  {
    id: 'nhl:NSH',
    league: 'nhl',
    codes: ['nsh'],
    strong: ['nashville predators', 'predators', 'preds'],
    city: ['nashville'],
  },
  {
    id: 'nhl:NJD',
    league: 'nhl',
    codes: ['njd', 'nj'],
    strong: ['new jersey devils', 'devils'],
    city: ['new jersey'],
  },
  {
    id: 'nhl:NYI',
    league: 'nhl',
    codes: ['nyi'],
    strong: ['new york islanders', 'ny islanders', 'islanders', 'new york i'],
    city: [],
  },
  {
    id: 'nhl:NYR',
    league: 'nhl',
    codes: ['nyr'],
    strong: ['new york rangers', 'ny rangers', 'rangers', 'new york r'],
    city: [],
  },
  {
    id: 'nhl:OTT',
    league: 'nhl',
    codes: ['ott'],
    strong: ['ottawa senators', 'senators', 'sens'],
    city: ['ottawa'],
  },
  {
    id: 'nhl:PHI',
    league: 'nhl',
    codes: ['phi'],
    strong: ['philadelphia flyers', 'flyers'],
    city: ['philadelphia'],
  },
  {
    id: 'nhl:PIT',
    league: 'nhl',
    codes: ['pit'],
    strong: ['pittsburgh penguins', 'penguins', 'pens'],
    city: ['pittsburgh'],
  },
  {
    id: 'nhl:SJS',
    league: 'nhl',
    codes: ['sjs', 'sj'],
    strong: ['san jose sharks', 'sharks'],
    city: ['san jose'],
  },
  {
    id: 'nhl:SEA',
    league: 'nhl',
    codes: ['sea'],
    strong: ['seattle kraken', 'kraken'],
    city: ['seattle'],
  },
  {
    id: 'nhl:STL',
    league: 'nhl',
    codes: ['stl'],
    strong: ['st louis blues', 'blues'],
    city: ['st louis'],
  },
  {
    id: 'nhl:TBL',
    league: 'nhl',
    codes: ['tbl', 'tb'],
    strong: ['tampa bay lightning', 'lightning', 'bolts'],
    city: ['tampa bay'],
  },
  {
    id: 'nhl:TOR',
    league: 'nhl',
    codes: ['tor'],
    strong: ['toronto maple leafs', 'maple leafs', 'leafs'],
    city: ['toronto'],
  },
  {
    id: 'nhl:UTA',
    league: 'nhl',
    codes: ['uta'],
    strong: ['utah mammoth', 'utah hockey club', 'mammoth'],
    city: ['utah'],
  },
  {
    id: 'nhl:VAN',
    league: 'nhl',
    codes: ['van'],
    strong: ['vancouver canucks', 'canucks'],
    city: ['vancouver'],
  },
  {
    id: 'nhl:VGK',
    league: 'nhl',
    codes: ['vgk', 'vgs', 'lv'],
    strong: ['vegas golden knights', 'golden knights', 'knights'],
    city: ['vegas', 'las vegas'],
  },
  {
    id: 'nhl:WSH',
    league: 'nhl',
    codes: ['wsh', 'was'],
    strong: ['washington capitals', 'capitals', 'caps'],
    city: ['washington'],
  },
  {
    id: 'nhl:WPG',
    league: 'nhl',
    codes: ['wpg'],
    strong: ['winnipeg jets', 'jets'],
    city: ['winnipeg'],
  },
  // MLB
  {
    id: 'mlb:ARI',
    league: 'mlb',
    codes: ['ari'],
    strong: ['arizona diamondbacks', 'diamondbacks', 'dbacks'],
    city: ['arizona'],
  },
  {
    id: 'mlb:ATL',
    league: 'mlb',
    codes: ['atl'],
    strong: ['atlanta braves', 'braves'],
    city: ['atlanta'],
  },
  {
    id: 'mlb:BAL',
    league: 'mlb',
    codes: ['bal'],
    strong: ['baltimore orioles', 'orioles'],
    city: ['baltimore'],
  },
  {
    id: 'mlb:BOS',
    league: 'mlb',
    codes: ['bos'],
    strong: ['boston red sox', 'red sox'],
    city: ['boston'],
  },
  {
    id: 'mlb:CHC',
    league: 'mlb',
    codes: ['chc'],
    strong: ['chicago cubs', 'cubs', 'chicago c'],
    city: [],
  },
  {
    id: 'mlb:CWS',
    league: 'mlb',
    codes: ['cws'],
    strong: ['chicago white sox', 'white sox', 'chicago ws'],
    city: [],
  },
  {
    id: 'mlb:CIN',
    league: 'mlb',
    codes: ['cin'],
    strong: ['cincinnati reds', 'reds'],
    city: ['cincinnati'],
  },
  {
    id: 'mlb:CLE',
    league: 'mlb',
    codes: ['cle'],
    strong: ['cleveland guardians', 'guardians'],
    city: ['cleveland'],
  },
  {
    id: 'mlb:COL',
    league: 'mlb',
    codes: ['col'],
    strong: ['colorado rockies', 'rockies'],
    city: ['colorado'],
  },
  {
    id: 'mlb:DET',
    league: 'mlb',
    codes: ['det'],
    strong: ['detroit tigers', 'tigers'],
    city: ['detroit'],
  },
  {
    id: 'mlb:HOU',
    league: 'mlb',
    codes: ['hou'],
    strong: ['houston astros', 'astros'],
    city: ['houston'],
  },
  {
    id: 'mlb:KC',
    league: 'mlb',
    codes: ['kc'],
    strong: ['kansas city royals', 'royals'],
    city: ['kansas city'],
  },
  {
    id: 'mlb:LAA',
    league: 'mlb',
    codes: ['laa'],
    strong: ['los angeles angels', 'la angels', 'angels', 'los angeles a'],
    city: [],
  },
  {
    id: 'mlb:LAD',
    league: 'mlb',
    codes: ['lad'],
    strong: ['los angeles dodgers', 'la dodgers', 'dodgers', 'los angeles d'],
    city: [],
  },
  {
    id: 'mlb:MIA',
    league: 'mlb',
    codes: ['mia'],
    strong: ['miami marlins', 'marlins'],
    city: ['miami'],
  },
  {
    id: 'mlb:MIL',
    league: 'mlb',
    codes: ['mil'],
    strong: ['milwaukee brewers', 'brewers'],
    city: ['milwaukee'],
  },
  {
    id: 'mlb:MIN',
    league: 'mlb',
    codes: ['min'],
    strong: ['minnesota twins', 'twins'],
    city: ['minnesota'],
  },
  {
    id: 'mlb:NYM',
    league: 'mlb',
    codes: ['nym'],
    strong: ['new york mets', 'ny mets', 'mets', 'new york m'],
    city: [],
  },
  {
    id: 'mlb:NYY',
    league: 'mlb',
    codes: ['nyy'],
    strong: ['new york yankees', 'ny yankees', 'yankees', 'new york y'],
    city: [],
  },
  {
    id: 'mlb:OAK',
    league: 'mlb',
    codes: ['oak', 'ath'],
    strong: ['athletics', 'oakland athletics'],
    city: ['oakland', 'sacramento'],
  },
  {
    id: 'mlb:PHI',
    league: 'mlb',
    codes: ['phi'],
    strong: ['philadelphia phillies', 'phillies'],
    city: ['philadelphia'],
  },
  {
    id: 'mlb:PIT',
    league: 'mlb',
    codes: ['pit'],
    strong: ['pittsburgh pirates', 'pirates'],
    city: ['pittsburgh'],
  },
  {
    id: 'mlb:SD',
    league: 'mlb',
    codes: ['sd'],
    strong: ['san diego padres', 'padres'],
    city: ['san diego'],
  },
  {
    id: 'mlb:SF',
    league: 'mlb',
    codes: ['sf'],
    strong: ['san francisco giants', 'sf giants'],
    city: ['san francisco'],
  },
  {
    id: 'mlb:SEA',
    league: 'mlb',
    codes: ['sea'],
    strong: ['seattle mariners', 'mariners'],
    city: ['seattle'],
  },
  {
    id: 'mlb:STL',
    league: 'mlb',
    codes: ['stl'],
    strong: ['st louis cardinals'],
    city: ['st louis'],
  },
  {
    id: 'mlb:TB',
    league: 'mlb',
    codes: ['tb'],
    strong: ['tampa bay rays', 'rays'],
    city: ['tampa bay'],
  },
  { id: 'mlb:TEX', league: 'mlb', codes: ['tex'], strong: ['texas rangers'], city: ['texas'] },
  {
    id: 'mlb:TOR',
    league: 'mlb',
    codes: ['tor'],
    strong: ['toronto blue jays', 'blue jays'],
    city: ['toronto'],
  },
  {
    id: 'mlb:WSH',
    league: 'mlb',
    codes: ['wsh', 'was'],
    strong: ['washington nationals', 'nationals', 'nats'],
    city: ['washington'],
  },
];

const PRO_LEAGUES = new Set(['nfl', 'nba', 'nhl', 'mlb']);

export function normalizeLeague(league: string | null): string | null {
  if (!league) return null;
  const key = league.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!key) return null;
  const words = new Set(normText(league).split(' '));
  // Women's leagues MUST be checked before men's ("womensbasketball" contains "mensbasketball").
  if (key.includes('wnba')) return 'wnba';
  if (key.includes('ncaaw') || (key.includes('women') && key.includes('basketball')))
    return 'ncaawb';
  // Non-major hockey / baseball leagues must never degrade into NHL or MLB.
  if (
    key.includes('pwhl') ||
    (key.includes('hockey') &&
      (key.includes('ncaa') || key.includes('college') || key.includes('women')))
  )
    return null;
  if (key.includes('baseball') && (key.includes('ncaa') || key.includes('college'))) return null;
  if (LEAGUE_PREFIX[key]) return key;
  if (
    key.includes('ncaam') ||
    key === 'ncaab' ||
    key === 'cbb' ||
    key === 'collegebasketball' ||
    key === 'ncaabasketball' ||
    (key.includes('men') && !key.includes('women') && key.includes('basketball'))
  )
    return 'ncaamb';
  if (key.includes('ncaaf') || key.includes('collegefootball')) return 'ncaafb';
  if (words.has('nfl') || key.includes('profootball') || key.includes('nationalfootballleague'))
    return 'nfl';
  if (words.has('nba') || key.includes('probasketball') || key.includes('nationalbasketball'))
    return 'nba';
  if (words.has('nhl') || key.includes('prohockey') || key.includes('nationalhockeyleague'))
    return 'nhl';
  if (words.has('mlb') || key.includes('probaseball') || key.includes('majorleaguebaseball'))
    return 'mlb';
  if (key.includes('premierleague') || words.has('epl')) return 'epl';
  if (words.has('ufc')) return 'ufc';
  if (words.has('mls')) return 'mls';
  return null;
}

/** Resolves a team name string to canonical pro team definitions (ONLY for NFL/NBA/NHL/MLB or unknown league). */
export function resolveTeams(text: string, league: string | null = null): TeamDef[] {
  const n = normText(text);
  if (!n) return [];
  const words = new Set(n.split(' '));
  const lg = normalizeLeague(league);
  // Never run non-pro leagues (college, soccer, WNBA, etc.) through the pro city dictionary!
  if (league && (!lg || !PRO_LEAGUES.has(lg))) return [];
  const pool = lg && PRO_LEAGUES.has(lg) ? TEAMS.filter((t) => t.league === lg) : TEAMS;

  // Score each team: multi-word full phrase > unique strong token > code > city name.
  // A word that belongs to no part of the team's name means another team ("Houston Cougars").
  const scored: { team: TeamDef; score: number }[] = [];
  for (const t of pool) {
    const own = new Set(
      [...t.strong, ...t.city, ...t.codes, 'the team moneyline ml'].join(' ').split(' '),
    );
    if (![...words].every((w) => own.has(w) || /^\d+$/.test(w))) continue;
    let best = 0;
    for (const s of t.strong) {
      if (hasPhrase(n, words, s)) best = Math.max(best, s.includes(' ') ? 4 : 3);
    }
    for (const c of t.codes) {
      if (words.has(c)) best = Math.max(best, 3);
    }
    for (const city of t.city) {
      if (hasPhrase(n, words, city)) best = Math.max(best, 2);
    }
    if (best > 0) scored.push({ team: t, score: best });
  }
  if (!scored.length) return [];
  const max = Math.max(...scored.map((s) => s.score));
  return scored.filter((s) => s.score === max).map((s) => s.team);
}

/**
 * Normalizes a non-pro / college school name for whole-school comparison:
 * strips market phrasing ("wins by over..."), keeps campus/state qualifiers ("A&T", "Tech", "(OH)", "Coastal"),
 * and expands trailing "St." / "St" to "state" (Kalshi writes "Utah St.").
 */
export function normalizeSchoolName(s: string): string {
  const stripped = s
    .replace(/^will\s+/i, '')
    .replace(/\s+wins?\b.*$/i, '')
    .replace(/\s+(?:over|under)\s+\d.*$/i, '')
    .replace(/\?+$/, '')
    .trim();
  return normText(stripped).replace(/\bst$/i, 'state');
}

// Nicknames of college teams. Only these may follow a school's name on a slip: what is left of
// "Kansas State Wildcats" after "Kansas" is not a nickname, so it is never Kansas.
const COLLEGE_NICKNAMES = new Set(
  `49ers, aggies, anteaters, antelopes, aztecs, badgers, bearcats, bearkats, bears, beavers, bengals,
  big green, big red, billikens, bison, black bears, black knights, blazers, blue demons, blue devils,
  blue hens, blue hose, blue raiders, bluejays, blue jays, bobcats, boilermakers, bonnies, braves, broncos,
  broncs, bruins, buccaneers, buckeyes, buffaloes, bulldogs, bulls, camels, cardinal, cardinals,
  catamounts, cavaliers, chanticleers, chippewas, cobbers, colonels, colonials, commodores, cornhuskers,
  cougars, cowboys, cowgirls, coyotes, crimson, crimson tide, crusaders, cyclones, deacons, delta devils,
  demon deacons, demons, dolphins, dons, dragons, ducks, dukes, eagles, explorers, falcons, fighting camels,
  fighting hawks, fighting illini, fighting irish, flames, flyers, friars, gaels, gamecocks, gators,
  golden bears, golden eagles, golden flashes, golden gophers, golden griffins, golden grizzlies,
  golden hurricane, golden lions, governors, great danes, green wave, greyhounds, grizzlies, hatters,
  hawkeyes, hawks, highlanders, hilltoppers, hokies, hoosiers, horned frogs, hornets, hoyas, hurricanes,
  huskers, huskies, islanders, jackrabbits, jaguars, jaspers, jayhawks, keydets, knights, lakers, lancers,
  leathernecks, leopards, lions, lobos, longhorns, lumberjacks, mastodons, matadors, mavericks, mean green,
  midshipmen, miners, minutemen, minutewomen, mocs, monarchs, mountain hawks, mountaineers, musketeers,
  mustangs, nittany lions, norse, ospreys, owls, paladins, panthers, patriots, peacocks, penguins, phoenix,
  pilots, pioneers, pirates, pride, privateers, purple aces, purple eagles, quakers, racers, ragin cajuns,
  raiders, rainbow warriors, rainbow wahine, ramblers, rams, rattlers, razorbacks, rebels, red flash,
  red foxes, red raiders, red storm, red wolves, redbirds, redhawks, retrievers, revolutionaries,
  river hawks, roadrunners, rockets, roos, royals, runnin bulldogs, runnin rebels, salukis, scarlet knights,
  screaming eagles, seahawks, seawolves, seminoles, sharks, shockers, skyhawks, sooners, spartans, spiders,
  stags, sun devils, sycamores, tar heels, terrapins, terps, terriers, texans, thunderbirds,
  thundering herd, tigers, titans, tommies, toreros, trailblazers, tribe, tritons, trojans, utes, vandals,
  vaqueros, vikings, volunteers, vols, warhawks, warriors, waves, wildcats, wolf pack, wolfpack, wolverines,
  wolves, yellow jackets, zips`
    .split(',')
    .map((name) => name.trim()),
);

// Other common names of a school -> the name Kalshi uses, both normalized.
const SCHOOL_ALIASES = new Map([
  ['brigham young', 'byu'],
  ['central florida', 'ucf'],
  ['connecticut', 'uconn'],
  ['hawaii', 'hawai i'],
  ['louisiana state', 'lsu'],
  ['massachusetts', 'umass'],
  ['miami florida', 'miami fl'],
  ['miami hurricanes', 'miami fl'],
  ['miami ohio', 'miami oh'],
  ['miami redhawks', 'miami oh'],
  ['mississippi', 'ole miss'],
  ['north carolina state', 'nc state'],
  ['pitt', 'pittsburgh'],
  ['southern california', 'usc'],
  ['southern methodist', 'smu'],
  ['st mary s', 'saint mary s'],
  ['texas christian', 'tcu'],
  ['unc', 'north carolina'],
  ['ut martin', 'tennessee martin'],
]);

/** A school's comparable names: as written and without its nickname. */
function schoolNames(text: string): string[] {
  const full = normalizeSchoolName(text).replace(/\blady\s+/, '');
  const words = full.split(' ');
  const cut = words.findIndex((_, i) => i > 0 && COLLEGE_NICKNAMES.has(words.slice(i).join(' ')));
  const names = [full];
  if (cut > 0) names.push(words.slice(0, cut).join(' ').replace(/\bst$/, 'state'));
  return names.map((name) => SCHOOL_ALIASES.get(name) ?? name);
}

/** Every word that can stand for one of these teams on a slip. */
export function nameWords(names: readonly string[], league: string | null): Set<string> {
  const teams = names.flatMap((name) => resolveTeams(name, league));
  const all = [...names, ...teams.flatMap((t) => [...t.strong, ...t.city, ...t.codes])];
  if (!teams.length) all.push(...COLLEGE_NICKNAMES, 'state', 'st');
  return new Set(all.flatMap((name) => normText(name).split(' ')));
}

const isProTeamName = (norm: string) =>
  TEAMS.some((t) => t.strong.some((name) => name.includes(' ') && name === norm));

/**
 * Checks whether a haystack (e.g. a Kalshi market title/yesLabel or game side) refers to a given team name.
 * - Pro leagues (NFL/NBA/NHL/MLB): uses league-scoped canonical team dictionary (zero same-city collisions).
 * - Non-pro / college leagues: compares whole normalized school names so any extra word
 *   (St, State, Tech, A&T, (OH), Coastal, West, Christian, etc.) is treated as a different school.
 */
export function textMatchesName(
  haystack: string,
  name: string,
  league: string | null = null,
): boolean {
  const h = normText(haystack);
  const n = normText(name);
  if (!h || !n) return false;
  const hWords = new Set(h.split(' '));
  const lg = normalizeLeague(league);
  const isNonProLeague = !!league && (!lg || !PRO_LEAGUES.has(lg));

  if (!isNonProLeague) {
    // If the name resolves to known pro team(s), require the haystack to match one of those exact team defs.
    const nameTeams = resolveTeams(n, league);
    if (!nameTeams.length && lg) return false;
    if (nameTeams.length) {
      return nameTeams.some((t) => {
        for (const s of t.strong) if (hasPhrase(h, hWords, s)) return true;
        for (const c of t.codes) if (hWords.has(c)) return true;
        for (const city of t.city) if (hasPhrase(h, hWords, city)) return true;
        return false;
      });
    }
  }

  // Whole-school comparison, also with either side of "A vs B".
  if (isProTeamName(n)) return false;
  const wanted = schoolNames(name).filter(Boolean);
  return (splitGameSides(haystack) ?? [haystack]).some((side) =>
    schoolNames(side).some((school) => wanted.includes(school)),
  );
}

/**
 * Checks whether a candidate matches a specific player name.
 * Requires exact first+last match (e.g. Jaylin Williams never matches Jalen Williams);
 * first-initial shorthand ("J. Williams") is only accepted if caller confirms uniqueness.
 */
export function playerMatchesCandidate(
  candidateText: string,
  playerName: string,
): 'exact' | 'initial' | null {
  const pNorm = normText(playerName).replace(/\./g, '');
  const pParts = pNorm.split(' ').filter((w) => w && !['jr', 'sr', 'ii', 'iii', 'iv'].includes(w));
  if (pParts.length < 2) return null;
  const cNorm = normText(candidateText).replace(/\./g, '');
  if (!cNorm) return null;

  // Full normalized name inside candidate text (e.g. "jaylin williams 10+" contains "jaylin williams").
  const full = pParts.join(' ');
  if (` ${cNorm} `.includes(` ${full} `)) return 'exact';

  // First initial + exact remaining surname tokens (e.g. "J Williams" vs "Jalen Williams").
  const first = pParts[0];
  const rest = pParts.slice(1).join(' ');
  if (first.length === 1 && ` ${cNorm} `.includes(` ${rest} `)) {
    // Verify the word immediately preceding the surname starts with that initial.
    const cWords = cNorm.split(' ');
    const r0 = pParts[1];
    const idx = cWords.indexOf(r0);
    if (idx > 0 && cWords[idx - 1].startsWith(first)) return 'initial';
  }
  return null;
}

/** The player's name as Kalshi gives it, from the contract's own fields. */
export function candidatePlayerText(c: KalshiCandidate): string {
  const ids = c.customStrike as Record<string, unknown> | null;
  const named = Object.entries(ids ?? {})
    .filter(([k, v]) => /player/i.test(k) && typeof v === 'string')
    .map(([, v]) => v);
  return [...named, c.yesLabel, c.title].join(' ').trim();
}

const LEAGUE_PREFIX: Record<string, string> = {
  nfl: 'KXNFL',
  nba: 'KXNBA',
  wnba: 'KXWNBA',
  nhl: 'KXNHL',
  mlb: 'KXMLB',
  ncaamb: 'KXNCAAMB',
  ncaab: 'KXNCAAMB',
  cbb: 'KXNCAAMB',
  ncaawb: 'KXNCAAWB',
  ncaafb: 'KXNCAAF',
  ncaaf: 'KXNCAAF',
  cfb: 'KXNCAAF',
  epl: 'KXEPL',
  ufc: 'KXUFC',
  mls: 'KXMLS',
};

const PERIOD_TOKEN_RE = /(?:1H|2H|1Q|2Q|3Q|4Q|1P|2P|3P|F5)/;
const MAX_PLAYER_EVENTS = 24;

/**
 * Parses a period into Kalshi's exact series prefix token:
 * - '' for full game
 * - '1H'|'2H'|'1Q'..'4Q'|'1P'..'3P'|'F5' for known periods
 * - null for any unrecognized period (must NEVER degrade into full game!)
 */
export function parsePeriod(period: string | null): string | null {
  if (!period) return '';
  const p = period.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!p || p === 'fullgame' || p === 'game' || p === 'regulation' || p === 'full') return '';
  if (p === '1h' || p === '1sthalf' || p === 'firsthalf') return '1H';
  if (p === '2h' || p === '2ndhalf' || p === 'secondhalf') return '2H';
  if (p === '1q' || p === '1stquarter' || p === 'firstquarter') return '1Q';
  if (p === '2q' || p === '2ndquarter' || p === 'secondquarter') return '2Q';
  if (p === '3q' || p === '3rdquarter' || p === 'thirdquarter') return '3Q';
  if (p === '4q' || p === '4thquarter' || p === 'fourthquarter') return '4Q';
  if (p === '1p' || p === '1stperiod' || p === 'firstperiod') return '1P';
  if (p === '2p' || p === '2ndperiod' || p === 'secondperiod') return '2P';
  if (p === '3p' || p === '3rdperiod' || p === 'thirdperiod') return '3P';
  if (p === 'f5' || p === '1st5' || p === 'first5' || p === 'first5innings') return 'F5';
  return null;
}

const STAT_EXACT_MAP: Record<string, Record<string, string>> = {
  KXNFL: {
    'passing yards': 'KXNFLPASSYDS',
    'pass yards': 'KXNFLPASSYDS',
    'pass yds': 'KXNFLPASSYDS',
    'passing yds': 'KXNFLPASSYDS',
    'passing touchdowns': 'KXNFLPASSTDS',
    'passing tds': 'KXNFLPASSTDS',
    'passing td': 'KXNFLPASSTDS',
    'pass touchdowns': 'KXNFLPASSTDS',
    'pass tds': 'KXNFLPASSTDS',
    'pass td': 'KXNFLPASSTDS',
    'passing attempts': 'KXNFLPASSATT',
    'pass attempts': 'KXNFLPASSATT',
    'pass att': 'KXNFLPASSATT',
    'passing completions': 'KXNFLPASSCOMP',
    'pass completions': 'KXNFLPASSCOMP',
    completions: 'KXNFLPASSCOMP',
    interceptions: 'KXNFLPASSINT',
    'pass interceptions': 'KXNFLPASSINT',
    'passing interceptions': 'KXNFLPASSINT',
    'interceptions thrown': 'KXNFLPASSINT',
    'rushing yards': 'KXNFLRSHYDS',
    'rush yards': 'KXNFLRSHYDS',
    'rush yds': 'KXNFLRSHYDS',
    'rushing yds': 'KXNFLRSHYDS',
    'rushing attempts': 'KXNFLRSHATT',
    'rush attempts': 'KXNFLRSHATT',
    carries: 'KXNFLRSHATT',
    'receiving yards': 'KXNFLRECYDS',
    'rec yards': 'KXNFLRECYDS',
    'rec yds': 'KXNFLRECYDS',
    'receiving yds': 'KXNFLRECYDS',
    receptions: 'KXNFLREC',
    catches: 'KXNFLREC',
    'anytime touchdown': 'KXNFLANYTD',
    'anytime touchdown scorer': 'KXNFLANYTD',
    'anytime td': 'KXNFLANYTD',
    'anytime td scorer': 'KXNFLANYTD',
    touchdowns: 'KXNFLANYTD',
    tds: 'KXNFLANYTD',
  },
  KXNBA: {
    points: 'KXNBAPTS',
    pts: 'KXNBAPTS',
    'points scored': 'KXNBAPTS',
    rebounds: 'KXNBAREB',
    reb: 'KXNBAREB',
    rebs: 'KXNBAREB',
    assists: 'KXNBAAST',
    ast: 'KXNBAAST',
    asts: 'KXNBAAST',
    '3 pointers': 'KXNBA3PT',
    '3 pointers made': 'KXNBA3PT',
    'three pointers': 'KXNBA3PT',
    'three pointers made': 'KXNBA3PT',
    threes: 'KXNBA3PT',
    'threes made': 'KXNBA3PT',
    'made threes': 'KXNBA3PT',
    '3pt': 'KXNBA3PT',
    '3pt made': 'KXNBA3PT',
    '3pm': 'KXNBA3PT',
    '3s': 'KXNBA3PT',
    '3s made': 'KXNBA3PT',
    steals: 'KXNBASTL',
    stl: 'KXNBASTL',
    stls: 'KXNBASTL',
    blocks: 'KXNBABLK',
    blk: 'KXNBABLK',
    blks: 'KXNBABLK',
    pra: 'KXNBAPRA',
    'points + rebounds + assists': 'KXNBAPRA',
    'pts + reb + ast': 'KXNBAPRA',
    'points rebounds assists': 'KXNBAPRA',
    'points + rebounds': 'KXNBAPR',
    'pts + reb': 'KXNBAPR',
    pr: 'KXNBAPR',
    'points + assists': 'KXNBAPA',
    'pts + ast': 'KXNBAPA',
    pa: 'KXNBAPA',
    'rebounds + assists': 'KXNBARA',
    'reb + ast': 'KXNBARA',
    ra: 'KXNBARA',
  },
  KXWNBA: {
    points: 'KXWNBAPTS',
    pts: 'KXWNBAPTS',
    rebounds: 'KXWNBAREB',
    assists: 'KXWNBAAST',
    '3 pointers': 'KXWNBA3PT',
    '3 pointers made': 'KXWNBA3PT',
    threes: 'KXWNBA3PT',
    'threes made': 'KXWNBA3PT',
    '3pt': 'KXWNBA3PT',
    '3pm': 'KXWNBA3PT',
  },
  KXNHL: {
    points: 'KXNHLPTS',
    pts: 'KXNHLPTS',
    assists: 'KXNHLAST',
    ast: 'KXNHLAST',
    goals: 'KXNHLGOAL',
    'anytime goal': 'KXNHLGOAL',
    'anytime goalscorer': 'KXNHLGOAL',
    goalscorer: 'KXNHLGOAL',
    saves: 'KXNHLSAVES',
    'goalie saves': 'KXNHLSAVES',
  },
  KXMLB: {
    hits: 'KXMLBHIT',
    'home runs': 'KXMLBHR',
    hrs: 'KXMLBHR',
    hr: 'KXMLBHR',
    'total bases': 'KXMLBTB',
    tb: 'KXMLBTB',
    rbis: 'KXMLBRBI',
    rbi: 'KXMLBRBI',
    strikeouts: 'KXMLBKS',
    'pitcher strikeouts': 'KXMLBKS',
    ks: 'KXMLBKS',
    hrr: 'KXMLBHRR',
    'hits + runs + rbis': 'KXMLBHRR',
  },
  KXEPL: {
    assists: 'KXEPLAST',
    goals: 'KXEPLANYGOAL',
    'anytime goalscorer': 'KXEPLANYGOAL',
    goalscorer: 'KXEPLANYGOAL',
  },
};

/** The Kalshi series of a stat, over all leagues. */
const seriesOf = (stat: string | null) =>
  Object.values(STAT_EXACT_MAP)
    .map((table) => table[normalizeStatKey(stat ?? '')])
    .filter(Boolean);

export const knownStat = (stat: string) => seriesOf(stat).length > 0;

/** Whether two stats on a slip ("PTS + REB", "Points & Rebounds") are the same known one. */
export const isSameStat = (a: string, b: string | null) =>
  knownStat(a) && seriesOf(a).join() === seriesOf(b).join();

/** Every word that names a stat. */
export const STAT_WORDS = new Set(
  Object.values(STAT_EXACT_MAP)
    .flatMap((table) => Object.keys(table))
    .flatMap((stat) => stat.match(/\b[a-z]{2,}\b/g) ?? []),
);

function normalizeStatKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\s*\+\s*/g, ' + ')
    .replace(/\s*&\s*|,\s*(?:and\s+)?/g, ' + ')
    .replace(/\band\b/g, '+')
    .replace(/\bo\/u\b/g, '')
    .replace(/[^a-z0-9+\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^(?:player|alt|alternate|total|combined)\s+/i, '')
    .trim();
}

/**
 * Maps a player-stat description to the exact Kalshi series for that league using a strict allowlist.
 * Extra qualifiers (first, last, longest, fantasy, attempts, power play, etc.) never match another stat.
 */
export function statSeriesFor(
  prefix: string,
  stat: string | null,
  exactWording: string | null,
): string[] {
  const table = STAT_EXACT_MAP[prefix];
  if (!table) return [];
  const raw = (stat || '').trim();
  if (raw) {
    const key = normalizeStatKey(raw);
    return table[key] ? [table[key]] : [];
  }
  // If stat field was omitted, extract only the trailing stat phrase after a numeric line ("20+ Points" -> "points").
  if (exactWording) {
    const m = /(?:\bover\b|\bunder\b|\d+(?:\.\d+)?\+?)\s+([a-z0-9+\-\s]+)$/i.exec(
      exactWording.trim(),
    );
    if (m) {
      const key = normalizeStatKey(m[1]);
      return table[key] ? [table[key]] : [];
    }
  }
  return [];
}

export function desiredSeriesForGame(
  prefix: string,
  market: MarketKind | null,
  period: string | null,
  stat: string | null,
  exactWording: string | null,
): string[] {
  const per = parsePeriod(period);
  if (per === null) return [];
  if (market === 'spread') return [per ? `${prefix}${per}SPREAD` : `${prefix}SPREAD`];
  if (market === 'total') return [per ? `${prefix}${per}TOTAL` : `${prefix}TOTAL`];
  if (market === 'team_total') return [per ? `${prefix}${per}TEAMTOTAL` : `${prefix}TEAMTOTAL`];
  if (market === 'period') {
    if (!per) return [];
    return [
      `${prefix}${per}`,
      `${prefix}${per}WINNER`,
      `${prefix}${per}SPREAD`,
      `${prefix}${per}TOTAL`,
    ];
  }
  if (market === 'player_stat') {
    if (per) return [];
    return statSeriesFor(prefix, stat, exactWording);
  }
  return per ? [`${prefix}${per}`, `${prefix}${per}WINNER`] : [`${prefix}GAME`];
}

export type KalshiSearchStatus = {
  kalshiError: boolean;
  partial: boolean;
};

export type KalshiSearchDeps = {
  kalshiApiUrl?: string;
  kalshiSearchUrl?: string;
  request?: typeof fetch;
  signal?: AbortSignal;
  status?: KalshiSearchStatus;
};

type FetchResult =
  { ok: true; status: number; data: any } | { ok: false; status: number; notFound: boolean };

async function fetchJsonResult(
  url: string,
  request: typeof fetch,
  timeoutMs = 8000,
  signal?: AbortSignal,
): Promise<FetchResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) return { ok: false, status: 0, notFound: false };
    try {
      const sig = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      const r = await request(url, { signal: sig, redirect: 'error' });
      if (r.status === 404) return { ok: false, status: 404, notFound: true };
      if (r.ok) return { ok: true, status: r.status, data: await r.json() };
      // Retry once on transient 429 / 5xx before reporting failure.
      if (attempt === 0 && (r.status === 429 || r.status >= 500) && !signal?.aborted) {
        await new Promise((res) => setTimeout(res, r.status === 429 ? 350 : 200));
        continue;
      }
      return { ok: false, status: r.status, notFound: false };
    } catch {
      if (attempt === 0 && !signal?.aborted) {
        await new Promise((res) => setTimeout(res, 200));
        continue;
      }
      return { ok: false, status: 0, notFound: false };
    }
  }
  return { ok: false, status: 0, notFound: false };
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
  const res = await fetchJsonResult(
    `${api}/events/${encodeURIComponent(key)}?with_nested_markets=true`,
    req,
    8000,
    deps.signal,
  );
  if (!res.ok) {
    if (!res.notFound && deps.status) deps.status.kalshiError = true;
    return [];
  }
  const data = res.data;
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
): Promise<{
  events: { eventTicker: string; title: string; subTitle: string }[];
  complete: boolean;
}> {
  const key = seriesTicker.toUpperCase();
  const cached = seriesEventsCache.get(key);
  if (cached) return { events: cached, complete: true };
  const api = (deps.kalshiApiUrl ?? config.kalshiApiUrl).replace(/\/+$/, '');
  const req = deps.request ?? fetch;
  const seen = new Set<string>();
  const events: { eventTicker: string; title: string; subTitle: string }[] = [];
  let cursor = '';
  let complete = true;
  // Follow pagination cursor (e.g. college basketball lists >150 open games at once).
  // Never cache failed or partial pages!
  for (let page = 0; page < 5; page++) {
    const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const res = await fetchJsonResult(
      `${api}/events?series_ticker=${encodeURIComponent(key)}&status=open&limit=100${qs}`,
      req,
      8000,
      deps.signal,
    );
    if (!res.ok) {
      if (!res.notFound) {
        complete = false;
        if (deps.status) {
          deps.status.kalshiError = true;
          if (events.length > 0) deps.status.partial = true;
        }
      }
      break;
    }
    const batch: any[] = res.data?.events ?? [];
    for (const e of batch) {
      if (typeof e?.event_ticker !== 'string') continue;
      const ticker = String(e.event_ticker).toUpperCase();
      if (seen.has(ticker)) continue;
      seen.add(ticker);
      events.push({
        eventTicker: ticker,
        title: String(e.title ?? ''),
        subTitle: String(e.sub_title ?? ''),
      });
    }
    const next = typeof res.data?.cursor === 'string' ? res.data.cursor : '';
    if (!next || !batch.length) break;
    if (page === 4) {
      complete = false;
      if (deps.status) deps.status.partial = true;
    }
    cursor = next;
  }
  if (complete) seriesEventsCache.set(key, events, 180_000);
  return { events, complete };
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
  const res = await fetchJsonResult(
    `${api}/milestones?related_event_ticker=${encodeURIComponent(key)}&limit=10`,
    req,
    8000,
    deps.signal,
  );
  if (!res.ok) return [];
  const related = [
    ...new Set<string>(
      (res.data?.milestones ?? []).flatMap((m: any) =>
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
  const res = await fetchJsonResult(
    `${api}/milestones?category=Sports&minimum_start_date=${encodeURIComponent(since)}&limit=100`,
    req,
    8000,
    deps.signal,
  );
  if (!res.ok) {
    if (!res.notFound && deps.status) deps.status.kalshiError = true;
    return [];
  }
  const list: { title: string; league: string; startDate: string; relatedEvents: string[] }[] = (
    res.data?.milestones ?? []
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
  const res = await fetchJsonResult(`${api}/series${qs}`, req, 12_000, deps.signal);
  if (!res.ok) {
    if (!res.notFound && deps.status) deps.status.kalshiError = true;
    return [];
  }
  // Keep only ticker, title and category so the 7 MB Sports response stays ~300 KB in memory.
  const list: { ticker: string; title: string; category: string }[] = (res.data?.series ?? [])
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
  const res = await fetchJsonResult(
    `${searchUrl}?query=${encodeURIComponent(query.trim())}`,
    req,
    5000,
    deps.signal,
  );
  if (!res.ok) return [];
  const pages: any[] = res.data?.current_page ?? res.data?.series ?? [];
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

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** Extracts YYYY-MM-DD from a Kalshi event ticker such as KXNFLGAME-27JAN10WASJAC. */
export function parseEventDate(eventTicker: string): string | null {
  const m = /-(\d{2})([A-Z]{3})(\d{2})/.exec(eventTicker.toUpperCase());
  if (!m) return null;
  const monIdx = MONTHS.indexOf(m[2]);
  if (monIdx < 0) return null;
  const day = Number(m[3]);
  if (day < 1 || day > 31) return null;
  return `20${m[1]}-${String(monIdx + 1).padStart(2, '0')}-${m[3]}`;
}

function dayDiff(isoA: string, isoB: string): number | null {
  const a = Date.parse(`${isoA.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${isoB.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round(Math.abs(a - b) / 86_400_000);
}

/** Splits "Team A vs Team B" or "Team A at Team B" into its two halves. */
export function splitGameSides(title: string): [string, string] | null {
  const parts = title.split(/\s+(?:vs\.?|at|@)\s+/i).map((s) => s.trim());
  return parts.length === 2 && parts[0] && parts[1] ? [parts[0], parts[1]] : null;
}

/** Checks that a Kalshi game event matches ALL known game teams on distinct sides of the matchup. */
function gameMatchesTeams(
  ev: { eventTicker: string; title: string; subTitle: string },
  gameTeams: readonly string[],
  league: string | null,
  matches = textMatchesName,
): boolean {
  if (!gameTeams.length) return false;
  const sides = splitGameSides(ev.title);
  const isNonPro = !!league && !PRO_LEAGUES.has(league);
  const subSides = isNonPro ? null : splitGameSides(ev.subTitle.replace(/\([^)]*\)/g, ''));
  const side0 = `${sides?.[0] ?? ''} ${subSides?.[0] ?? ''}`.trim();
  const side1 = `${sides?.[1] ?? ''} ${subSides?.[1] ?? ''}`.trim();

  if (gameTeams.length >= 2 && side0 && side1) {
    // Check that team A matches one side and team B matches the OTHER side.
    const [a, b] = gameTeams;
    const direct = matches(side0, a, league) && matches(side1, b, league);
    const swapped = matches(side0, b, league) && matches(side1, a, league);
    return direct || swapped;
  }

  // Only one team known: require it to match exactly one side.
  if (side0 && side1) {
    const m0 = matches(side0, gameTeams[0], league);
    const m1 = matches(side1, gameTeams[0], league);
    return m0 !== m1;
  }
  return matches(ev.title, gameTeams[0], league);
}

function prefixToLeague(prefix: string): string | null {
  for (const [k, v] of Object.entries(LEAGUE_PREFIX)) if (v === prefix) return k;
  return null;
}

function milestoneSeriesMatches(
  relEventTicker: string,
  market: MarketKind | null,
  per: string,
): boolean {
  const series = relEventTicker.split('-')[0].toUpperCase();
  const hasPeriod = PERIOD_TOKEN_RE.test(series);
  if (per === '' && hasPeriod) return false;
  if (per !== '' && !series.includes(per)) return false;

  if (market === 'spread') return series.endsWith('SPREAD');
  if (market === 'team_total') return series.endsWith('TEAMTOTAL');
  if (market === 'total') return series.endsWith('TOTAL') && !series.endsWith('TEAMTOTAL');
  if (market === 'period')
    return (
      per !== '' &&
      (series.endsWith(per) ||
        series.endsWith(`${per}WINNER`) ||
        series.endsWith(`${per}SPREAD`) ||
        series.endsWith(`${per}TOTAL`))
    );
  if (market === 'player_stat') return false;
  return per === ''
    ? series.endsWith('GAME')
    : series.endsWith(per) || series.endsWith(`${per}WINNER`);
}

/** "Kansas Something" could be Kansas, but the rest of the name is not a known nickname. */
function mayBeSchool(school: string, name: string): boolean {
  const known = `${normalizeSchoolName(school)} `;
  const full = normalizeSchoolName(name);
  return (
    !isProTeamName(full) &&
    full.startsWith(known) &&
    !/^(?:st|state|tech|a|christian|southern|city|valley)\b/.test(full.slice(known.length))
  );
}

/** Bets on one game, where code alone can find the contract or say that there is none. */
export const isGameBet = (bet: Pick<ExtractedLeg, 'market' | 'league'>) =>
  ['winner', 'spread', 'total', 'team_total', 'player_stat', 'period'].includes(bet.market ?? '') ||
  (!!normalizeLeague(bet.league) && bet.market !== 'future');

/** Finds a player's contracts when the slip does not show the game. */
async function findPlayerCandidates(
  bet: ExtractedLeg,
  prefixes: readonly string[],
  deps: KalshiSearchDeps,
): Promise<KalshiCandidate[]> {
  const player = bet.pickedTeamOrPlayer;
  if (!player) return [];
  let complete = true;
  const open: { eventTicker: string; date: string | null }[] = [];
  const series = prefixes.flatMap((p) =>
    desiredSeriesForGame(p, 'player_stat', bet.period, bet.stat, bet.exactWording),
  );
  await parallelLimit(series, 4, async (ticker) => {
    const list = await fetchSeriesOpenEvents(ticker, deps);
    complete &&= list.complete;
    for (const e of list.events)
      open.push({ eventTicker: e.eventTicker, date: parseEventDate(e.eventTicker) });
  });
  const near = (days: number) =>
    open.filter((e) => e.date && dayDiff(bet.eventDate!, e.date) === days);
  const sameDay = bet.eventDate ? near(0) : [];
  const events = (bet.eventDate ? (sameDay.length ? sameDay : near(1)) : open)
    .sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999'))
    .slice(0, MAX_PLAYER_EVENTS);

  const found: { candidate: KalshiCandidate; exact: boolean }[] = [];
  await parallelLimit(events, 4, async (e) => {
    for (const candidate of await fetchEventMarkets(e.eventTicker, deps)) {
      const match = playerMatchesCandidate(candidatePlayerText(candidate), player);
      if (match) found.push({ candidate, exact: match === 'exact' });
    }
  });
  const certain =
    complete &&
    !deps.status?.kalshiError &&
    events.length < MAX_PLAYER_EVENTS &&
    (!bet.eventDate || sameDay.length > 0) &&
    found.every((f) => f.exact) &&
    new Set(found.map((f) => f.candidate.eventTicker)).size === 1;
  return found
    .map((f) => f.candidate)
    .sort((a, b) => (a.eventDate ?? '').localeCompare(b.eventDate ?? ''))
    .map((c) =>
      certain
        ? c
        : {
            ...c,
            ambiguousGame: true,
            warningNote: 'The game is not on the screenshot. Confirm the player and the game.',
          },
    );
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
    const direct = await fetchJsonResult(
      `${api}/markets/${encodeURIComponent(ticker)}`,
      req,
      8000,
      deps.signal,
    );
    if (direct.ok && direct.data?.market) {
      const evTicker = direct.data.market.event_ticker;
      if (evTicker) add(await fetchEventMarkets(evTicker, deps));
      const one = toCandidate(direct.data.market);
      if (one && !found.has(one.ticker)) found.set(one.ticker, one);
      if (found.size) return [...found.values()];
    }
    const asEvent = await fetchEventMarkets(ticker, deps);
    if (asEvent.length) return asEvent;
  }

  // 2. Sports game markets: strictly identify ONE game (teams + date), then fetch ONLY the right period/stat series.
  const league = normalizeLeague(bet.league);
  const playerName = bet.market === 'player_stat' ? normText(bet.pickedTeamOrPlayer ?? '') : '';
  const gameTeams = [...new Set(bet.teamsOrPlayer)].filter((t) => t && normText(t) !== playerName);
  const pick = bet.pickedTeamOrPlayer;
  if (!playerName && pick && !gameTeams.some((t) => textMatchesName(t, pick, league)))
    gameTeams.push(pick);

  if (isGameBet(bet)) {
    const per = parsePeriod(bet.period);
    if (per === null) return []; // Unrecognized period never degrades into full game.
    // If a league is explicitly stated on the bet slip but unrecognized (e.g. PWHL, NCAA Hockey, College Baseball),
    // NEVER fall back to searching the 6 US major leagues!
    const hasUnrecognizedLeague = !!bet.league && !league;
    const prefixes = league
      ? [LEAGUE_PREFIX[league]]
      : hasUnrecognizedLeague
        ? []
        : ['KXNFL', 'KXNBA', 'KXNHL', 'KXMLB', 'KXNCAAMB', 'KXNCAAF'];
    if (!gameTeams.length)
      return bet.market === 'player_stat' ? findPlayerCandidates(bet, prefixes, deps) : [];

    type MatchedGame = {
      prefix: string;
      eventTicker: string;
      gameTitle: string;
      eventDate: string | null;
      diff: number | null;
    };
    const matchedGames: MatchedGame[] = [];

    let anyIncompleteList = false;
    const searchGames = async (matches: typeof textMatchesName) => {
      await parallelLimit(prefixes, 4, async (prefix) => {
        const pLeague = prefixToLeague(prefix);
        const { events: gameEvents, complete } = await fetchSeriesOpenEvents(`${prefix}GAME`, deps);
        if (!complete) anyIncompleteList = true;
        for (const ev of gameEvents) {
          if (!gameMatchesTeams(ev, gameTeams, pLeague, matches)) continue;
          const evDate = parseEventDate(ev.eventTicker);
          const diff = bet.eventDate && evDate ? dayDiff(bet.eventDate, evDate) : null;
          matchedGames.push({
            prefix,
            eventTicker: ev.eventTicker,
            gameTitle: ev.title,
            eventDate: evDate,
            diff,
          });
        }
      });
    };
    await searchGames(textMatchesName);
    const unclearSchool = !matchedGames.length && !anyIncompleteList;
    if (unclearSchool)
      await searchGames(
        (school, name, pLeague) =>
          textMatchesName(school, name, pLeague) ||
          (!!pLeague?.startsWith('ncaa') && mayBeSchool(school, name)),
      );

    // Strict date filtering:
    // - Exact day (diff 0) -> exact if unique and game list complete.
    // - Neighbor day (diff 1) -> exact ONLY if BOTH teams are on the slip and matched;
    //   with only ONE team visible, mark ambiguousGame + warning naming both dates!
    let chosenGame: MatchedGame | null = null;
    let ambiguousGame = false;
    let warningNote: string | undefined;
    if (matchedGames.length) {
      if (bet.eventDate) {
        const exactDay = matchedGames.filter((g) => g.diff === 0);
        if (exactDay.length === 1) {
          chosenGame = exactDay[0];
        } else if (exactDay.length > 1) {
          chosenGame = exactDay[0];
          ambiguousGame = true;
        } else {
          const nearDay = matchedGames.filter((g) => g.diff === 1);
          if (nearDay.length === 1) {
            chosenGame = nearDay[0];
            if (gameTeams.length < 2) {
              ambiguousGame = true;
              warningNote = `Slip date (${bet.eventDate}) differs from Kalshi game date (${chosenGame.eventDate ?? 'unknown'}). Confirm this is the right game.`;
            }
          }
          // diff > 1 (e.g. finished game from last week vs next week's game) -> strictly NO match!
        }
      } else if (matchedGames.length === 1) {
        chosenGame = matchedGames[0];
      } else {
        const sorted = [...matchedGames].sort((a, b) =>
          (a.eventDate || '9999').localeCompare(b.eventDate || '9999'),
        );
        chosenGame = sorted[0];
        ambiguousGame = true;
      }
    }
    if (unclearSchool && chosenGame) {
      ambiguousGame = true;
      warningNote = `Could not tell for certain which schools these are: ${gameTeams.join(', ')}. Confirm the game before posting.`;
    }
    if (anyIncompleteList && chosenGame) {
      ambiguousGame = true;
      warningNote ??=
        'Kalshi returned a partial game list; confirm this is the right game before posting.';
    }

    if (chosenGame) {
      const suffix = chosenGame.eventTicker.includes('-')
        ? chosenGame.eventTicker.slice(chosenGame.eventTicker.indexOf('-'))
        : '';
      const targetSeries = desiredSeriesForGame(
        chosenGame.prefix,
        bet.market,
        bet.period,
        bet.stat,
        bet.exactWording,
      );
      if (!targetSeries.length) return [];

      const eventTickersToFetch = new Set<string>();
      for (const s of targetSeries) if (suffix) eventTickersToFetch.add(`${s}${suffix}`);
      const related = await fetchMilestoneRelatedEvents(chosenGame.eventTicker, deps);
      for (const rel of related) {
        if (targetSeries.some((s) => rel.startsWith(`${s}-`))) eventTickersToFetch.add(rel);
      }
      await parallelLimit([...eventTickersToFetch].slice(0, 6), 4, async (evTicker) => {
        const list = await fetchEventMarkets(evTicker, deps);
        add(
          list.map((c) => ({
            ...c,
            eventTitle: chosenGame!.gameTitle || c.eventTitle,
            eventDate: chosenGame!.eventDate || c.eventDate,
            ...(ambiguousGame ? { ambiguousGame: true } : {}),
            ...(warningNote ? { warningNote } : {}),
          })),
        );
      });
      return [...found.values()];
    }

    // Fallback: scan cached Sports milestones ONLY for non-major sports (e.g. soccer, tennis).
    // Never let an unrecognized league (PWHL, NCAA Hockey, College Baseball) match a major US league milestone!
    if (bet.market === 'player_stat') return [];
    const milestones = await fetchSportsMilestones(deps);
    const matchingMilestones = milestones
      .filter((m) => {
        if (hasUnrecognizedLeague && m.league) {
          const msNorm = normalizeLeague(m.league);
          if (msNorm && ['nfl', 'nba', 'nhl', 'mlb', 'ncaamb', 'ncaafb'].includes(msNorm))
            return false;
        }
        const sides = splitGameSides(m.title);
        if (gameTeams.length >= 2 && sides) {
          const direct =
            textMatchesName(sides[0], gameTeams[0], league) &&
            textMatchesName(sides[1], gameTeams[1], league);
          const swapped =
            textMatchesName(sides[0], gameTeams[1], league) &&
            textMatchesName(sides[1], gameTeams[0], league);
          if (!direct && !swapped) return false;
        } else {
          if (!gameTeams.every((t) => textMatchesName(m.title, t, league))) return false;
        }
        if (bet.eventDate && m.startDate) {
          const d = dayDiff(bet.eventDate, m.startDate.slice(0, 10));
          if (d !== null && d > 1) return false;
        }
        return true;
      })
      .sort((a, b) => a.startDate.localeCompare(b.startDate));

    const bestMs = matchingMilestones[0];
    if (bestMs) {
      const msAmbiguous = !bet.eventDate && matchingMilestones.length > 1;
      const relEvents = bestMs.relatedEvents.filter((rel) =>
        milestoneSeriesMatches(rel, bet.market, per),
      );
      await parallelLimit(relEvents.slice(0, 4), 4, async (ev) => {
        const list = await fetchEventMarkets(ev, deps);
        add(
          list.map((c) => ({
            ...c,
            eventTitle: bestMs.title || c.eventTitle,
            eventDate: bestMs.startDate ? bestMs.startDate.slice(0, 10) : c.eventDate,
            ...(msAmbiguous ? { ambiguousGame: true } : {}),
          })),
        );
      });
    }
    return [...found.values()];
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
    const { events: openEvents } = await fetchSeriesOpenEvents(series, deps);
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
