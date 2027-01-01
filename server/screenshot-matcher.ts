import Decimal from 'decimal.js';
import { canonicalLegs, optionSymbol, type KalshiLeg } from '../shared/instruments.ts';
import { americanOddsPayout, betToContracts } from '../shared/trade-entry.ts';
import { futuresProducts } from './coinbase-futures.ts';
import { config } from './config.ts';
import {
  findKalshiCandidates,
  normalizeLeague,
  normText,
  parsePeriod,
  playerMatchesCandidate,
  textMatchesName,
  type KalshiCandidate,
  type KalshiSearchDeps,
  type KalshiSearchStatus,
} from './kalshi-search.ts';
import { buildLegInstrument, type Event, type Instrument } from './ledger.ts';
import { parallelLimit } from './pricing.ts';
import {
  pickCandidateContract,
  pickCandidateContractsBatch,
  type CandidateSummary,
  type ExtractedLeg,
  type ExtractedTrade,
  type OpenAIOptions,
} from './screenshot-ai.ts';

export type LineChoice = {
  main: KalshiCandidate;
  tie: KalshiCandidate | null;
  matchQuality: 'exact' | 'closest';
  closestNote: string | null;
};

export type MatchQuality = 'exact' | 'closest' | 'check' | 'none';

const isIntegerLine = (n: number) => Math.abs(n - Math.round(n)) < 1e-9;
const PERIOD_TOKEN_RE = /(?:1H|2H|1Q|2Q|3Q|4Q|1P|2P|3P|F5)/;
const MAX_PICK_CALLS = 2;
const PICK_BATCH_SIZE = 10;

function formatLine(n: number) {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
}

/**
 * Deterministic Kalshi line selector & tie-breaker:
 * - Exact half-point line -> exact match
 * - Exact whole-number line with adjacent .5 contracts (same event + custom_strike) -> main + tie (exact)
 * - Otherwise nearest line in the same direction; on equal distance, take the stricter line
 *   with the same winning condition (higher floor_strike for YES, lower floor_strike for NO).
 */
export function selectLineCandidate(
  candidates: readonly KalshiCandidate[],
  targetLine: number,
  outcome: 'yes' | 'no',
  betLabelForNote?: string,
): LineChoice | null {
  const eligible = candidates.filter(
    (c) => c.strikeType === 'greater' && c.floorStrike !== null && Number.isFinite(c.floorStrike),
  );
  if (!eligible.length) return null;

  // 1. Exact half-point match.
  const exact = eligible.find((c) => Math.abs(c.floorStrike! - targetLine) < 1e-9);
  if (exact) return { main: exact, tie: null, matchQuality: 'exact', closestNote: null };

  // 2. Exact whole-number line paired with tie contract (same event + custom_strike).
  if (isIntegerLine(targetLine)) {
    const n = Math.round(targetLine);
    const mainStrike = outcome === 'yes' ? n + 0.5 : n - 0.5;
    const tieStrike = outcome === 'yes' ? n - 0.5 : n + 0.5;
    const mainCand = eligible.find((c) => Math.abs(c.floorStrike! - mainStrike) < 1e-9);
    if (mainCand) {
      const tieCand = eligible.find(
        (c) =>
          Math.abs(c.floorStrike! - tieStrike) < 1e-9 &&
          c.eventTicker === mainCand.eventTicker &&
          JSON.stringify(c.customStrike ?? null) === JSON.stringify(mainCand.customStrike ?? null),
      );
      if (tieCand) {
        return { main: mainCand, tie: tieCand, matchQuality: 'exact', closestNote: null };
      }
    }
  }

  // 3. Closest match with equal-distance tie-break toward the same winning condition.
  const sorted = [...eligible].sort((a, b) => {
    const da = Math.abs(a.floorStrike! - targetLine);
    const db = Math.abs(b.floorStrike! - targetLine);
    if (Math.abs(da - db) > 1e-9) return da - db;
    // Equal distance: YES -> higher floor_strike (stricter); NO -> lower floor_strike (stricter).
    return outcome === 'yes' ? b.floorStrike! - a.floorStrike! : a.floorStrike! - b.floorStrike!;
  });
  const best = sorted[0];
  const note = `Closest match: over ${formatLine(best.floorStrike!)} (${outcome.toUpperCase()}) instead of ${betLabelForNote || formatLine(targetLine)}`;
  return { main: best, tie: null, matchQuality: 'closest', closestNote: note };
}

export type MatchedLegResult = {
  bet: string;
  matchQuality: MatchQuality;
  closestNote: string | null;
  ticker: string | null;
  outcome: 'yes' | 'no' | null;
  title: string | null;
  eventSummary: string | null;
  ambiguousGame?: boolean;
  warningNote?: string;
  kalshiError?: boolean;
  yesAsk: string | null;
  noAsk: string | null;
  yesBid: string | null;
  noBid: string | null;
  tie: { ticker: string; outcome: 'yes' | 'no'; title: string } | null;
  alternatives: {
    ticker: string;
    title: string;
    yesLabel: string;
    yesAsk: string | null;
    noAsk: string | null;
  }[];
};

export type ReviewTradeCard = {
  id: string;
  selected: boolean;
  action: 'buy' | 'sell';
  kind: 'stock' | 'etf' | 'option' | 'crypto' | 'perp' | 'prediction' | 'custom';
  platform: string;
  bet: string | null;
  eventSummary: string | null;
  matchQuality: MatchQuality;
  closestNote: string | null;
  instrument: Instrument | null;
  quantity: string;
  price: string;
  fee: string;
  leverage: string;
  stake: string;
  payout: string;
  odds: string;
  executedAt: string | null;
  executedLocal: string | null;
  maxSellQuantity: string | null;
  livePrice: string | null;
  liveSource: string | null;
  status: 'open' | 'won' | 'lost' | 'cashed_out' | null;
  bonusBet: boolean;
  alreadyDecided: boolean;
  warnings: string[];
  missingFields: string[];
  legs: MatchedLegResult[];
  alternatives: {
    ticker: string;
    title: string;
    yesLabel: string;
    yesAsk: string | null;
    noAsk: string | null;
  }[];
  prefill: {
    kind: string;
    symbol: string;
    side: 'buy' | 'sell';
    price: string;
    quantity: string;
    platform: string;
    optionExpiry?: string;
    optionStrike?: string;
    optionType?: string;
  };
};

function describeExtractedLeg(leg: ExtractedLeg): string {
  if (leg.exactWording) return leg.exactWording;
  if (leg.market === 'spread' && leg.pickedTeamOrPlayer && leg.line !== null)
    return `${leg.pickedTeamOrPlayer} ${leg.line > 0 ? '+' : ''}${leg.line}`;
  if ((leg.market === 'total' || leg.market === 'team_total') && leg.overUnder && leg.line !== null)
    return `${leg.pickedTeamOrPlayer ? leg.pickedTeamOrPlayer + ' ' : ''}${leg.overUnder === 'over' ? 'Over' : 'Under'} ${leg.line}`;
  if (leg.market === 'player_stat' && leg.pickedTeamOrPlayer && leg.line !== null)
    return `${leg.pickedTeamOrPlayer} ${leg.overUnder === 'under' ? 'Under' : 'Over'} ${leg.line} ${leg.stat || ''}`.trim();
  if (leg.pickedTeamOrPlayer) return leg.pickedTeamOrPlayer;
  return leg.symbol || 'Bet';
}

function toAlt(c: KalshiCandidate) {
  return {
    ticker: c.ticker,
    title: c.title,
    yesLabel: c.yesLabel,
    yesAsk: c.yesAsk,
    noAsk: c.noAsk,
  };
}

function formatEventSummary(c: Pick<KalshiCandidate, 'eventTitle' | 'eventDate'>): string | null {
  const parts = [c.eventTitle, c.eventDate].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

function emptyLegResult(
  bet: string,
  alternatives: ReturnType<typeof toAlt>[] = [],
): MatchedLegResult {
  return {
    bet,
    matchQuality: 'none',
    closestNote: null,
    ticker: null,
    outcome: null,
    title: null,
    eventSummary: null,
    yesAsk: null,
    noAsk: null,
    yesBid: null,
    noBid: null,
    tie: null,
    alternatives,
  };
}

/** Extracts Kalshi's own team identifier from a market's custom_strike or ticker suffix (e.g. JAC7 -> JAC). */
function marketTeamKey(c: KalshiCandidate): string {
  const cs = c.customStrike as Record<string, unknown> | null;
  if (cs && typeof cs === 'object') {
    for (const k of ['football_team', 'basketball_team', 'hockey_team', 'baseball_team', 'team']) {
      if (typeof cs[k] === 'string' && cs[k]) return `cs:${cs[k]}`;
    }
  }
  const suffix = c.ticker.split('-').at(-1) || '';
  const code = suffix.replace(/\d+$/, '');
  return code ? `code:${code}` : `title:${normText(c.yesLabel || c.title)}`;
}

function marketTeamCode(c: KalshiCandidate): string {
  const suffix = c.ticker.split('-').at(-1) || '';
  return suffix.replace(/\d+$/, '');
}

const PRO_LEAGUES = new Set(['nfl', 'nba', 'nhl', 'mlb']);

/** Checks candidate fields separately so college/soccer whole-school matching works against yesLabel ("Marist") or title ("Marist wins"). */
function candidateMatchesTeam(c: KalshiCandidate, team: string, league: string | null): boolean {
  if (textMatchesName(c.yesLabel, team, league)) return true;
  if (textMatchesName(c.title, team, league)) return true;
  const lg = normalizeLeague(league);
  if (!league || (lg && PRO_LEAGUES.has(lg))) {
    const code = marketTeamCode(c);
    if (code && textMatchesName(code, team, league)) return true;
  }
  return false;
}

/**
 * Groups single-game candidates by Kalshi's team bucket and identifies the unique bucket
 * matching `pickedTeam`. Returns null if 0 or >1 buckets match (never guesses on ambiguity).
 */
function pickUniqueTeamBucket(
  candidates: readonly KalshiCandidate[],
  pickedTeam: string,
  league: string | null,
): { matched: KalshiCandidate[]; others: Map<string, KalshiCandidate[]> } | null {
  const buckets = new Map<string, KalshiCandidate[]>();
  for (const c of candidates) {
    const key = marketTeamKey(c);
    const list = buckets.get(key) ?? [];
    list.push(c);
    buckets.set(key, list);
  }
  const matchingKeys: string[] = [];
  for (const [key, list] of buckets) {
    if (candidateMatchesTeam(list[0], pickedTeam, league)) matchingKeys.push(key);
  }
  if (matchingKeys.length !== 1) return null;
  const matchedKey = matchingKeys[0];
  const others = new Map<string, KalshiCandidate[]>();
  for (const [k, v] of buckets) if (k !== matchedKey) others.set(k, v);
  return { matched: buckets.get(matchedKey)!, others };
}

/**
 * Unified contract-target & outcome derivation shared by deterministic matching and AI verification:
 * - side null -> sportsbook rules (-X => picked YES, +X => opponent NO, over => YES, under => NO).
 * - side set ('yes' | 'no') on a line contract -> follows the wording + side decision table so
 *   "Under 44.5" + yes => NO, "Jaguars +3.5" + yes => opponent NO, "wins by over N" + side => named team + side,
 *   and ambiguous combinations (under + no, ±N spread + no, other side+line) force 'check'.
 */
function deriveLineSpec(leg: ExtractedLeg): {
  outcome: 'yes' | 'no' | null;
  targetTeam: 'picked' | 'opponent';
  uncertain?: boolean;
} {
  if (leg.side === null) {
    if (leg.overUnder === 'over' || leg.overUnder === 'under') {
      return { outcome: leg.overUnder === 'under' ? 'no' : 'yes', targetTeam: 'picked' };
    }
    if (leg.line !== null && (leg.market === 'spread' || leg.market === 'period' || !leg.market)) {
      return leg.line > 0
        ? { outcome: 'no', targetTeam: 'opponent' }
        : { outcome: 'yes', targetTeam: 'picked' };
    }
    return { outcome: null, targetTeam: 'picked' };
  }

  // Non-line markets with side set (e.g. winner, futures): side applies directly.
  if (leg.line === null) {
    return { outcome: leg.side, targetTeam: 'picked' };
  }

  const w = (leg.exactWording || '').toLowerCase();
  const hasWinsBy = /\bwins?\s+by\b/.test(w);
  const signedSpread = /(?:^|[\s(])([+-])\d+(?:\.\d+)?(?:\b|$)/.exec(w);
  const isSpread =
    leg.market === 'spread' || (!leg.market && !leg.overUnder && (hasWinsBy || !!signedSpread));

  if (isSpread) {
    if (hasWinsBy) return { outcome: leg.side, targetTeam: 'picked' };
    if (signedSpread) {
      const isPlus = signedSpread[1] === '+';
      if (leg.side === 'yes') {
        return isPlus
          ? { outcome: 'no', targetTeam: 'opponent' }
          : { outcome: 'yes', targetTeam: 'picked' };
      }
      return {
        outcome: isPlus ? 'no' : 'yes',
        targetTeam: isPlus ? 'opponent' : 'picked',
        uncertain: true,
      };
    }
    return { outcome: leg.side, targetTeam: 'picked', uncertain: true };
  }

  const isUnder = leg.overUnder === 'under' || /\bunder\b/.test(w);
  const isOver =
    !isUnder &&
    (leg.overUnder === 'over' ||
      /\bover\b|\b\d+(?:\.\d+)?\s*\+|\bat least\b|\bwins?\s+by\s+over\b/.test(w));

  if (isUnder) {
    if (leg.side === 'yes') return { outcome: 'no', targetTeam: 'picked' };
    return { outcome: 'no', targetTeam: 'picked', uncertain: true };
  }
  if (isOver) {
    return { outcome: leg.side, targetTeam: 'picked' };
  }
  return { outcome: leg.side, targetTeam: 'picked', uncertain: true };
}

function candidatePlayerText(c: KalshiCandidate): string {
  const cs = c.customStrike as Record<string, unknown> | null;
  const playerField =
    cs && typeof cs === 'object'
      ? Object.entries(cs)
          .filter(([k, v]) => /player/i.test(k) && typeof v === 'string')
          .map(([, v]) => String(v))
          .join(' ')
      : '';
  return `${playerField} ${c.yesLabel} ${c.title}`.trim();
}

function candidatePlayerKey(c: KalshiCandidate): string {
  const cs = c.customStrike as Record<string, unknown> | null;
  if (cs && typeof cs === 'object') {
    for (const [k, v] of Object.entries(cs))
      if (/player/i.test(k) && typeof v === 'string' && v) return v.toLowerCase();
  }
  return normText((c.yesLabel || c.title).split(':')[0]);
}

/**
 * Matches player-prop candidates by full player name (Jaylin Williams != Jalen Williams).
 * Allows first-initial shorthand ("J. Williams") ONLY if it resolves to exactly one player.
 */
function filterCandidatesForPlayer(
  candidates: readonly KalshiCandidate[],
  playerName: string,
): KalshiCandidate[] {
  const exact = candidates.filter(
    (c) => playerMatchesCandidate(candidatePlayerText(c), playerName) === 'exact',
  );
  if (exact.length) {
    const uniquePlayers = new Set(exact.map(candidatePlayerKey));
    return uniquePlayers.size === 1 ? exact : [];
  }
  const initial = candidates.filter(
    (c) => playerMatchesCandidate(candidatePlayerText(c), playerName) === 'initial',
  );
  if (initial.length) {
    const uniquePlayers = new Set(initial.map(candidatePlayerKey));
    return uniquePlayers.size === 1 ? initial : [];
  }
  return [];
}

function matchKalshiDeterministically(
  leg: ExtractedLeg,
  candidates: readonly KalshiCandidate[],
):
  | { choice: LineChoice; outcome: 'yes' | 'no'; forceCheck?: boolean }
  | { winner: KalshiCandidate; outcome: 'yes' | 'no' }
  | null {
  if (!candidates.length) return null;

  // 1. Direct Kalshi ticker match.
  if (leg.symbol) {
    const sym = leg.symbol.trim().toUpperCase();
    const direct = candidates.find((c) => c.ticker === sym);
    if (direct && (leg.side === 'yes' || leg.side === 'no')) {
      return { winner: direct, outcome: leg.side };
    }
  }

  // Ensure all deterministic game matches operate on ONE event (never a mixed pool of two games).
  const eventTickers = new Set(candidates.map((c) => c.eventTicker).filter(Boolean));

  const spec = deriveLineSpec(leg);

  // 2. Spread bet (uses deriveLineSpec: contract-side slips follow named team + side; sportsbook +X flips to opponent NO).
  if (leg.market === 'spread' && leg.line !== null && leg.pickedTeamOrPlayer && spec.outcome) {
    const spreadCands = candidates.filter(
      (c) => c.strikeType === 'greater' && c.floorStrike !== null,
    );
    if (spreadCands.length && eventTickers.size <= 1) {
      const bucketed = pickUniqueTeamBucket(spreadCands, leg.pickedTeamOrPlayer, leg.league);
      if (!bucketed) return null;
      let targetCands: KalshiCandidate[] | null = null;
      if (spec.targetTeam === 'picked') {
        targetCands = bucketed.matched;
      } else if (bucketed.others.size === 1) {
        targetCands = [...bucketed.others.values()][0];
      }
      if (targetCands) {
        const picked = selectLineCandidate(
          targetCands,
          Math.abs(leg.line),
          spec.outcome,
          leg.exactWording || `${leg.pickedTeamOrPlayer} ${leg.line > 0 ? '+' : ''}${leg.line}`,
        );
        if (picked) return { choice: picked, outcome: spec.outcome, forceCheck: !!spec.uncertain };
      }
    }
  }

  // 3. Total / team total / player stat with numeric line and outcome (from side or over/under).
  if (
    (leg.market === 'total' || leg.market === 'team_total' || leg.market === 'player_stat') &&
    leg.line !== null &&
    spec.outcome
  ) {
    let pool = candidates.filter((c) => c.strikeType === 'greater' && c.floorStrike !== null);
    if (eventTickers.size > 1) return null;
    if (leg.market === 'team_total') {
      if (!leg.pickedTeamOrPlayer) return null;
      const bucketed = pickUniqueTeamBucket(pool, leg.pickedTeamOrPlayer, leg.league);
      if (!bucketed) return null;
      pool = bucketed.matched;
    } else if (leg.market === 'player_stat') {
      if (!leg.pickedTeamOrPlayer) return null;
      pool = filterCandidatesForPlayer(pool, leg.pickedTeamOrPlayer);
    }
    if (pool.length) {
      const picked = selectLineCandidate(
        pool,
        Math.abs(leg.line),
        spec.outcome,
        leg.exactWording || `${leg.overUnder ?? 'over'} ${leg.line}`,
      );
      if (picked) return { choice: picked, outcome: spec.outcome, forceCheck: !!spec.uncertain };
    }
  }

  // 4. Winner / moneyline bet where line is null, no over/under, and exactly one candidate matches the picked team.
  if (
    (!leg.market || leg.market === 'winner') &&
    leg.line === null &&
    !leg.overUnder &&
    leg.pickedTeamOrPlayer
  ) {
    const nonLine = candidates.filter((c) => c.floorStrike === null);
    const teamMatches = nonLine.filter((c) =>
      candidateMatchesTeam(c, leg.pickedTeamOrPlayer!, leg.league),
    );
    if (teamMatches.length === 1) {
      return { winner: teamMatches[0], outcome: leg.side === 'no' ? 'no' : 'yes' };
    }
  }

  return null;
}

const STOP_WORDS = new Set([
  'will',
  'the',
  'win',
  'wins',
  'over',
  'under',
  'for',
  'and',
  'points',
  'goals',
  'game',
  'yes',
  'no',
]);

function significantWords(text: string): string[] {
  return normText(text)
    .split(' ')
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

/**
 * Verifies a second-stage AI contract pick in code. AI NEVER unilaterally declares 'exact':
 * code validates period, team/player, side, line, and non-game option/event overlap.
 * What code cannot prove becomes 'check' (unticked) or 'none'.
 */
const MONTH_PATTERNS: [string, RegExp][] = [
  ['JAN', /\bjan(?:uary)?\b/i],
  ['FEB', /\bfeb(?:ruary)?\b/i],
  ['MAR', /\bmar(?:ch)?\b/i],
  ['APR', /\bapr(?:il)?\b/i],
  ['MAY', /\bmay\b/i],
  ['JUN', /\bjun(?:e)?\b/i],
  ['JUL', /\bjul(?:y)?\b/i],
  ['AUG', /\baug(?:ust)?\b/i],
  ['SEP', /\bsep(?:t(?:ember)?)?\b/i],
  ['OCT', /\boct(?:ober)?\b/i],
  ['NOV', /\bnov(?:ember)?\b/i],
  ['DEC', /\bdec(?:ember)?\b/i],
];

function extractMonths(text: string): string[] {
  const out = new Set<string>();
  for (const [code, re] of MONTH_PATTERNS) if (re.test(text)) out.add(code);
  const tickerMonth = /-\d{2}(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(?:\d{2}|-|$)/i.exec(
    text,
  );
  if (tickerMonth) out.add(tickerMonth[1].toUpperCase());
  return [...out];
}

function extractYears(text: string, eventTicker = ''): string[] {
  const out = new Set<string>([...text.matchAll(/\b(20\d{2})\b/g)].map((m) => m[1]));
  const tickerYr = /-(\d{2})(?:[A-Z]{3}|-|$)/.exec(eventTicker)?.[1];
  if (tickerYr) out.add(`20${tickerYr}`);
  return [...out];
}

/**
 * Verifies a second-stage AI contract pick in code. AI NEVER unilaterally declares 'exact':
 * code validates period, side, team/player, line, and date/option consistency.
 * Non-game AI picks (futures, politics, economics, crypto_price) always return 'check' (or 'none' on mismatch).
 */
function verifyAiPick(
  leg: ExtractedLeg,
  betText: string,
  picked: { ticker: string | null; outcome: 'yes' | 'no' | null },
  candidates: readonly KalshiCandidate[],
  alts: ReturnType<typeof toAlt>[],
): MatchedLegResult {
  if (!picked.ticker || !picked.outcome) return emptyLegResult(betText, alts);
  const chosen = candidates.find((c) => c.ticker === picked.ticker);
  if (!chosen) return emptyLegResult(betText, alts);

  // 1. Period verification.
  const per = parsePeriod(leg.period);
  if (per === null) return emptyLegResult(betText, alts);
  const seriesHasPeriod = PERIOD_TOKEN_RE.test(chosen.seriesTicker);
  if (per === '' && seriesHasPeriod) return emptyLegResult(betText, alts);
  if (per !== '' && !chosen.seriesTicker.includes(per)) return emptyLegResult(betText, alts);

  // 2. Code-derived side verification using the same deriveLineSpec helper.
  const spec = deriveLineSpec(leg);
  if (!spec.uncertain && spec.outcome && picked.outcome !== spec.outcome) {
    return emptyLegResult(betText, alts);
  }

  // 3. Reject mismatched market kinds.
  if (leg.market === 'other' && chosen.seriesTicker.endsWith('GAME')) {
    return emptyLegResult(betText, alts);
  }
  if (!leg.market && leg.line !== null && chosen.floorStrike === null) {
    return emptyLegResult(betText, alts);
  }

  // 4. Team / player verification on sports markets.
  const isGameSports =
    leg.market === 'winner' ||
    leg.market === 'spread' ||
    leg.market === 'total' ||
    leg.market === 'team_total' ||
    leg.market === 'player_stat' ||
    leg.market === 'period';

  if (leg.market === 'player_stat') {
    if (!leg.pickedTeamOrPlayer) return emptyLegResult(betText, alts);
    const matching = filterCandidatesForPlayer([chosen], leg.pickedTeamOrPlayer);
    if (!matching.length) return emptyLegResult(betText, alts);
  } else if (isGameSports && leg.pickedTeamOrPlayer) {
    const matchesPicked = candidateMatchesTeam(chosen, leg.pickedTeamOrPlayer, leg.league);
    if (!spec.uncertain && spec.targetTeam === 'opponent') {
      if (matchesPicked || picked.outcome !== 'no') return emptyLegResult(betText, alts);
    } else if (!spec.uncertain && !matchesPicked) {
      return emptyLegResult(betText, alts);
    }
  }

  // 5. Line contracts: code verifies exact vs closest + tie pairing (ambiguous or uncertain always becomes 'check').
  if (leg.line !== null) {
    if (chosen.strikeType === 'greater' && chosen.floorStrike !== null) {
      const siblings = candidates.filter(
        (c) =>
          c.eventTicker === chosen.eventTicker &&
          JSON.stringify(c.customStrike ?? null) === JSON.stringify(chosen.customStrike ?? null),
      );
      const verified = selectLineCandidate(
        siblings.length ? siblings : [chosen],
        Math.abs(leg.line),
        picked.outcome,
        betText,
      );
      if (verified) {
        const q: MatchQuality =
          verified.main.ambiguousGame || spec.uncertain ? 'check' : verified.matchQuality;
        return {
          bet: betText,
          matchQuality: q,
          closestNote: verified.closestNote,
          ticker: verified.main.ticker,
          outcome: picked.outcome,
          title: verified.main.title || verified.main.yesLabel,
          eventSummary: formatEventSummary(verified.main),
          ambiguousGame: verified.main.ambiguousGame,
          warningNote: verified.main.warningNote,
          yesAsk: verified.main.yesAsk,
          noAsk: verified.main.noAsk,
          yesBid: verified.main.yesBid,
          noBid: verified.main.noBid,
          tie: verified.tie
            ? {
                ticker: verified.tie.ticker,
                outcome: picked.outcome,
                title: verified.tie.title || verified.tie.yesLabel,
              }
            : null,
          alternatives: alts,
        };
      }
    }
    return {
      bet: betText,
      matchQuality: 'check',
      closestNote: null,
      ticker: chosen.ticker,
      outcome: picked.outcome,
      title: chosen.title || chosen.yesLabel,
      eventSummary: formatEventSummary(chosen),
      ambiguousGame: chosen.ambiguousGame,
      warningNote: chosen.warningNote,
      yesAsk: chosen.yesAsk,
      noAsk: chosen.noAsk,
      yesBid: chosen.yesBid,
      noBid: chosen.noBid,
      tie: null,
      alternatives: alts,
    };
  }

  // 6. Sports game markets or "other" props that fell through deterministic matching are never auto-marked 'exact'.
  if (isGameSports || leg.market === 'other') {
    return {
      bet: betText,
      matchQuality: 'check',
      closestNote: null,
      ticker: chosen.ticker,
      outcome: picked.outcome,
      title: chosen.title || chosen.yesLabel,
      eventSummary: formatEventSummary(chosen),
      ambiguousGame: chosen.ambiguousGame,
      warningNote: chosen.warningNote,
      yesAsk: chosen.yesAsk,
      noAsk: chosen.noAsk,
      yesBid: chosen.yesBid,
      noBid: chosen.noBid,
      tie: null,
      alternatives: alts,
    };
  }

  // 7. Non-game prediction / futures / politics / economics / crypto_price:
  //    Reject hard date/option contradictions; otherwise always return 'check' so the player confirms.
  const fullHay = `${chosen.eventTitle} ${chosen.title} ${chosen.yesLabel} ${chosen.ticker}`;
  const fullNorm = normText(fullHay);
  const wording = leg.exactWording || '';

  const reqYears = extractYears(wording);
  const candYears = extractYears(fullHay, chosen.eventTicker);
  if (reqYears.length && candYears.length && !reqYears.some((y) => candYears.includes(y))) {
    return emptyLegResult(betText, alts);
  }

  const reqMonths = extractMonths(wording);
  const candMonths = extractMonths(`${chosen.eventTitle} ${chosen.title} ${chosen.eventTicker}`);
  if (reqMonths.length && candMonths.length && !reqMonths.some((m) => candMonths.includes(m))) {
    return emptyLegResult(betText, alts);
  }

  if (leg.pickedTeamOrPlayer) {
    const pickedWords = significantWords(leg.pickedTeamOrPlayer);
    const matchesTeam = candidateMatchesTeam(chosen, leg.pickedTeamOrPlayer, leg.league);
    if (!matchesTeam && pickedWords.length > 0 && !pickedWords.some((w) => fullNorm.includes(w))) {
      return emptyLegResult(betText, alts);
    }
  }

  return {
    bet: betText,
    matchQuality: 'check',
    closestNote: null,
    ticker: chosen.ticker,
    outcome: picked.outcome,
    title: chosen.title || chosen.yesLabel,
    eventSummary: formatEventSummary(chosen),
    ambiguousGame: chosen.ambiguousGame,
    warningNote: chosen.warningNote,
    yesAsk: chosen.yesAsk,
    noAsk: chosen.noAsk,
    yesBid: chosen.yesBid,
    noBid: chosen.noBid,
    tie: null,
    alternatives: alts,
  };
}

function toSummary(c: KalshiCandidate): CandidateSummary {
  return {
    ticker: c.ticker,
    eventTicker: c.eventTicker,
    title: c.title,
    yesLabel: c.yesLabel,
    floorStrike: c.floorStrike,
    strikeType: c.strikeType,
    yesAsk: c.yesAsk,
    noAsk: c.noAsk,
  };
}

function deterministicResult(
  betText: string,
  det: NonNullable<ReturnType<typeof matchKalshiDeterministically>>,
  alts: ReturnType<typeof toAlt>[],
): MatchedLegResult {
  if ('winner' in det) {
    return {
      bet: betText,
      matchQuality: det.winner.ambiguousGame ? 'check' : 'exact',
      closestNote: null,
      ticker: det.winner.ticker,
      outcome: det.outcome,
      title: det.winner.title || det.winner.yesLabel,
      eventSummary: formatEventSummary(det.winner),
      ambiguousGame: det.winner.ambiguousGame,
      warningNote: det.winner.warningNote,
      yesAsk: det.winner.yesAsk,
      noAsk: det.winner.noAsk,
      yesBid: det.winner.yesBid,
      noBid: det.winner.noBid,
      tie: null,
      alternatives: alts,
    };
  }
  const { main, tie, matchQuality, closestNote } = det.choice;
  return {
    bet: betText,
    matchQuality: main.ambiguousGame || det.forceCheck ? 'check' : matchQuality,
    closestNote,
    ticker: main.ticker,
    outcome: det.outcome,
    title: main.title || main.yesLabel,
    eventSummary: formatEventSummary(main),
    ambiguousGame: main.ambiguousGame,
    warningNote: main.warningNote,
    yesAsk: main.yesAsk,
    noAsk: main.noAsk,
    yesBid: main.yesBid,
    noBid: main.noBid,
    tie: tie
      ? { ticker: tie.ticker, outcome: det.outcome, title: tie.title || tie.yesLabel }
      : null,
    alternatives: alts,
  };
}

export async function matchKalshiLeg(
  leg: ExtractedLeg,
  deps: KalshiSearchDeps & { openai?: OpenAIOptions } = {},
): Promise<MatchedLegResult> {
  const betText = describeExtractedLeg(leg);
  const status: KalshiSearchStatus = { kalshiError: false, partial: false };
  const candidates = await findKalshiCandidates(leg, { ...deps, status });
  const alts = candidates.slice(0, 12).map(toAlt);
  if (!candidates.length) {
    const empty = emptyLegResult(betText);
    if (status.kalshiError) empty.kalshiError = true;
    return empty;
  }

  const det = matchKalshiDeterministically(leg, candidates);
  if (det) return deterministicResult(betText, det, alts);

  const picked = await pickCandidateContract(leg, candidates.map(toSummary), deps.openai);
  return verifyAiPick(leg, betText, picked, candidates, alts);
}

async function checkCoinbaseSpot(
  symbol: string,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  const base = symbol
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '')
    .replace(/-USD$/, '');
  if (!/^[A-Z0-9]{1,30}$/.test(base)) return null;
  const pair = `${base}-USD`;
  try {
    const sig = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(6000)])
      : AbortSignal.timeout(6000);
    const r = await request(
      `https://api.coinbase.com/api/v3/brokerage/market/products/${encodeURIComponent(pair)}`,
      { signal: sig, redirect: 'error' },
    );
    if (!r.ok) return null;
    const j = (await r.json()) as any;
    const price = typeof j?.price === 'string' && /^\d+(\.\d+)?$/.test(j.price) ? j.price : null;
    return { pair, price };
  } catch {
    return null;
  }
}

const US_ZONE_OFFSETS: Record<string, string> = {
  EST: '-05:00',
  EDT: '-04:00',
  CST: '-06:00',
  CDT: '-05:00',
  MST: '-07:00',
  MDT: '-06:00',
  PST: '-08:00',
  PDT: '-07:00',
  UTC: 'Z',
  GMT: 'Z',
};

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

/**
 * Parses an extracted timestamp without ever guessing "now" or forcing server UTC onto a local time:
 * - Explicit timezone -> exact UTC ISO string in `executedAt`.
 * - Wall-clock date+time without timezone (e.g. "Jan 1, 2026 7:05 PM") -> `executedLocal` ("2026-01-01T19:05")
 *   for the browser to convert in the player's own timezone.
 * - Missing/unparseable -> both null so the UI marks time as missing.
 */
export function parseExtractedTime(raw: string | null): {
  executedAt: string | null;
  executedLocal: string | null;
} {
  if (!raw || !raw.trim()) return { executedAt: null, executedLocal: null };
  const s = raw.trim();

  // ISO with explicit offset / Z
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const ms = Date.parse(s);
    if (Number.isFinite(ms) && ms <= Date.now() + 60_000)
      return { executedAt: new Date(ms).toISOString(), executedLocal: null };
    return { executedAt: null, executedLocal: null };
  }

  // Named timezone suffix (EST, EDT, CST, PST, ET, CT, MT, PT, UTC, GMT)
  const tzMatch = /\b(EST|EDT|CST|CDT|MST|MDT|PST|PDT|UTC|GMT|ET|CT|MT|PT)\b/i.exec(s);
  if (tzMatch) {
    const tz = tzMatch[1].toUpperCase();
    const cleaned = s.replace(tzMatch[0], '').trim();
    const local = parseWallClock(cleaned);
    if (local) {
      let offset = US_ZONE_OFFSETS[tz];
      if (!offset) {
        // Map bare ET/CT/MT/PT using month-aware standard/daylight approximation via IANA zone.
        const iana =
          tz === 'ET'
            ? 'America/New_York'
            : tz === 'CT'
              ? 'America/Chicago'
              : tz === 'MT'
                ? 'America/Denver'
                : 'America/Los_Angeles';
        const iso = wallClockInZoneToIso(local, iana);
        if (iso && Date.parse(iso) <= Date.now() + 60_000)
          return { executedAt: iso, executedLocal: null };
      } else {
        const ms = Date.parse(`${local}:00${offset}`);
        if (Number.isFinite(ms) && ms <= Date.now() + 60_000)
          return { executedAt: new Date(ms).toISOString(), executedLocal: null };
      }
    }
    const ms = Date.parse(s);
    if (Number.isFinite(ms) && ms <= Date.now() + 60_000)
      return { executedAt: new Date(ms).toISOString(), executedLocal: null };
    return { executedAt: null, executedLocal: null };
  }

  // No timezone on the screenshot -> keep wall-clock local string for the browser to interpret.
  const local = parseWallClock(s);
  return local
    ? { executedAt: null, executedLocal: local }
    : { executedAt: null, executedLocal: null };
}

function parseWallClock(s: string): string | null {
  const pad = (n: number) => String(n).padStart(2, '0');
  // ISO-like without offset: 2026-01-01T19:05 or 2026-01-01 19:05
  let m = /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{1,2}):(\d{2})/.exec(s);
  if (m) {
    const [, y, mo, d, h, mi] = m;
    return `${y}-${mo}-${d}T${pad(Number(h))}:${mi}`;
  }
  // "Jan 1, 2026, 7:05 PM" or "January 1 2026 19:05"
  m =
    /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4}),?\s*(?:at\s+)?(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i.exec(
      s,
    );
  if (m) {
    const mon = MONTH_MAP[m[1].slice(0, 3).toLowerCase()];
    if (!mon) return null;
    let h = Number(m[4]);
    const ap = m[6]?.toUpperCase();
    if (ap === 'PM' && h < 12) h += 12;
    if (ap === 'AM' && h === 12) h = 0;
    return `${m[3]}-${pad(mon)}-${pad(Number(m[2]))}T${pad(h)}:${m[5]}`;
  }
  // "01/01/2026 7:05 PM"
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i.exec(s);
  if (m) {
    let h = Number(m[4]);
    const ap = m[6]?.toUpperCase();
    if (ap === 'PM' && h < 12) h += 12;
    if (ap === 'AM' && h === 12) h = 0;
    return `${m[3]}-${pad(Number(m[1]))}-${pad(Number(m[2]))}T${pad(h)}:${m[5]}`;
  }
  return null;
}

function wallClockInZoneToIso(localYmdHm: string, timeZone: string): string | null {
  const utcGuess = Date.parse(`${localYmdHm}:00Z`);
  if (!Number.isFinite(utcGuess)) return null;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(utcGuess))
      .map((p) => [p.type, p.value]),
  );
  const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  const offsetMs = shown - utcGuess;
  return new Date(utcGuess - offsetMs).toISOString();
}

function sideLooksWrong(
  outcome: 'yes' | 'no',
  priceStr: string,
  yesAsk: string | null,
  noAsk: string | null,
): string | null {
  if (!yesAsk || !noAsk || !priceStr) return null;
  const p = Number(priceStr);
  const side = Number(outcome === 'no' ? noAsk : yesAsk);
  const other = Number(outcome === 'no' ? yesAsk : noAsk);
  if (!(p > 0) || !(side > 0) || !(other > 0)) return null;
  if (Math.abs(p - other) + 0.05 < Math.abs(p - side)) {
    return `Side may be flipped: entry ${(p * 100).toFixed(1)}¢ is closer to ${outcome === 'no' ? 'YES' : 'NO'} (${(other * 100).toFixed(1)}¢) than ${outcome.toUpperCase()} (${(side * 100).toFixed(1)}¢).`;
  }
  return null;
}

export async function buildReviewCards(
  trades: readonly ExtractedTrade[],
  context: {
    ownEvents: readonly Event[];
    holdings: readonly {
      instrument: Instrument;
      quantity: string;
      quote: { price: string } | null;
    }[];
    alpacaConfigured: boolean;
  },
  deps: KalshiSearchDeps & {
    openai?: OpenAIOptions;
    coinbaseRequest?: typeof fetch;
    deadlineMs?: number;
  } = {},
): Promise<ReviewTradeCard[]> {
  const cards: ReviewTradeCard[] = [];
  const cbReq = deps.coinbaseRequest ?? deps.request ?? fetch;
  const deadline = deps.deadlineMs ?? Date.now() + 75_000;
  const outerSignal = deps.signal ?? deps.openai?.signal;
  const deadlineCtrl = new AbortController();
  const deadlineTimer = setTimeout(
    () => deadlineCtrl.abort(new Error('deadline exceeded')),
    Math.max(1, deadline - Date.now()),
  );
  deadlineTimer.unref?.();
  const signal = outerSignal
    ? AbortSignal.any([outerSignal, deadlineCtrl.signal])
    : deadlineCtrl.signal;
  const remainingMs = () => Math.max(0, deadline - Date.now());
  try {
    const isDuplicate = (instrumentId: string | undefined, qty: string, action: 'buy' | 'sell') => {
      if (!instrumentId || !qty) return false;
      let qDec: Decimal;
      try {
        qDec = new Decimal(qty).abs().toDecimalPlaces(2);
        if (action === 'sell') qDec = qDec.neg();
      } catch {
        return false;
      }
      return context.ownEvents.some((e) => {
        if (e.voidedAt || e.data.type !== 'trade') return false;
        if (e.data.instrument.id !== instrumentId) return false;
        return new Decimal(e.data.quantity).toDecimalPlaces(2).eq(qDec);
      });
    };

    // Pre-match all Kalshi prediction/sportsbook/parlay legs across all trades with bounded batched AI picking.
    type PendingLegJob = {
      tradeIdx: number;
      legIdx: number;
      leg: ExtractedLeg;
      betText: string;
      candidates: KalshiCandidate[];
      alts: ReturnType<typeof toAlt>[];
      result: MatchedLegResult | null;
    };
    const kalshiJobsByTrade = new Map<number, PendingLegJob[]>();

    for (let idx = 0; idx < trades.length; idx++) {
      const t = trades[idx];
      if (
        t.type === 'stock' ||
        t.type === 'etf' ||
        t.type === 'option' ||
        t.type === 'crypto' ||
        t.type === 'perp'
      )
        continue;
      const isParlay = t.type === 'parlay' || t.legs.length >= 2;
      const keepSide =
        t.type === 'prediction' || (t.type === 'parlay' && /kalshi|robinhood/i.test(t.app || ''));
      const rawLegs: ExtractedLeg[] = isParlay
        ? t.legs.map((leg) => ({
            ...leg,
            side: keepSide ? leg.side : null,
            league: leg.league || t.league,
            eventDate: leg.eventDate || t.eventDate,
            teamsOrPlayer:
              leg.teamsOrPlayer.length >= 2 || !t.teamsOrPlayer.length
                ? leg.teamsOrPlayer
                : [...new Set([...leg.teamsOrPlayer, ...t.teamsOrPlayer])],
          }))
        : [
            {
              exactWording: t.exactWording,
              teamsOrPlayer: t.teamsOrPlayer,
              pickedTeamOrPlayer: t.pickedTeamOrPlayer,
              league: t.league,
              market: t.market,
              stat: t.stat,
              period: t.period,
              line: t.line,
              overUnder: t.overUnder,
              side: keepSide ? t.side : null,
              eventDate: t.eventDate,
              symbol: t.symbol,
            },
          ];
      kalshiJobsByTrade.set(
        idx,
        rawLegs.map((leg, legIdx) => ({
          tradeIdx: idx,
          legIdx,
          leg,
          betText: describeExtractedLeg(leg),
          candidates: [],
          alts: [],
          result: null,
        })),
      );
    }

    const allJobs = [...kalshiJobsByTrade.values()].flat();
    if (allJobs.length) {
      // 1. Fetch Kalshi candidates for all legs in parallel (capped concurrency 4, respecting shared deadline).
      await parallelLimit(allJobs, 4, async (job) => {
        if (signal.aborted || remainingMs() < 100) {
          const empty = emptyLegResult(job.betText);
          empty.kalshiError = true;
          job.result = empty;
          return;
        }
        const status: KalshiSearchStatus = { kalshiError: false, partial: false };
        const candidates = await findKalshiCandidates(job.leg, { ...deps, signal, status });
        job.candidates = candidates;
        job.alts = candidates.slice(0, 12).map(toAlt);
        if (!candidates.length) {
          const empty = emptyLegResult(job.betText);
          if (status.kalshiError) empty.kalshiError = true;
          job.result = empty;
          return;
        }
        const det = matchKalshiDeterministically(job.leg, candidates);
        if (det) job.result = deterministicResult(job.betText, det, job.alts);
      });

      // 2. Batch all remaining undecided legs into at most MAX_PICK_CALLS paid AI calls within the shared deadline.
      const undecided = allJobs.filter((j) => !j.result && j.candidates.length > 0);
      let pickCalls = 0;
      for (let i = 0; i < undecided.length; i += PICK_BATCH_SIZE) {
        const slice = undecided.slice(i, i + PICK_BATCH_SIZE);
        if (pickCalls >= MAX_PICK_CALLS || signal?.aborted || remainingMs() < 4000) {
          for (const j of slice) j.result = emptyLegResult(j.betText, j.alts);
          continue;
        }
        pickCalls++;
        try {
          const pickedMap = await pickCandidateContractsBatch(
            slice.map((j, k) => ({
              id: `${j.tradeIdx}:${j.legIdx}:${k}`,
              bet: j.leg,
              candidates: j.candidates.map(toSummary),
            })),
            {
              ...deps.openai,
              signal,
              timeoutMs: Math.min(deps.openai?.timeoutMs ?? 25_000, remainingMs()),
            },
          );
          for (let k = 0; k < slice.length; k++) {
            const j = slice[k];
            const picked = pickedMap.get(`${j.tradeIdx}:${j.legIdx}:${k}`) ?? {
              ticker: null,
              outcome: null,
            };
            j.result = verifyAiPick(j.leg, j.betText, picked, j.candidates, j.alts);
          }
        } catch {
          for (const j of slice) j.result = emptyLegResult(j.betText, j.alts);
        }
      }
    }

    for (let idx = 0; idx < trades.length; idx++) {
      const t = trades[idx];
      const isCashOut = t.status === 'cashed_out';
      const action: 'buy' | 'sell' = t.action === 'sell' || isCashOut ? 'sell' : 'buy';
      let alreadyDecided = t.status === 'won' || t.status === 'lost';
      const warnings: string[] = [];
      const missingFields: string[] = [];
      const platform = (t.app || '').trim();
      if (!platform) missingFields.push('platform');
      const fee = t.fee !== null && t.fee >= 0 ? new Decimal(t.fee).toFixed() : '0';
      const { executedAt, executedLocal } = parseExtractedTime(t.time);
      if (!executedAt && !executedLocal) missingFields.push('time');

      if (alreadyDecided)
        warnings.push(
          `This bet is already ${t.status?.replace('_', ' ')}. Decided bets cannot be added from a screenshot.`,
        );
      if (t.bonusBet)
        warnings.push('Marked as a bonus or free bet. Check whether it counts under the rules.');

      // --- Stocks, ETFs, Options (Alpaca) ---
      if (t.type === 'stock' || t.type === 'etf' || t.type === 'option') {
        const sym = (t.symbol || '').toUpperCase().replace(/[^A-Z0-9.]/g, '');
        const provider = context.alpacaConfigured ? 'alpaca' : 'manual';
        let instrument: Instrument | null = null;
        if (t.type === 'option') {
          if (!sym) missingFields.push('symbol');
          if (!t.optionExpiry) missingFields.push('expiry');
          if (t.optionStrike === null) missingFields.push('strike');
          if (!t.optionType) missingFields.push('call/put');
          if (sym && t.optionExpiry && t.optionStrike !== null && t.optionType) {
            const strike = new Decimal(t.optionStrike).toFixed();
            try {
              instrument = {
                id: `option:${sym}:${t.optionExpiry}:${t.optionType}:${strike}:100`,
                label: `${sym} ${t.optionExpiry} ${strike} ${t.optionType}`,
                kind: 'option',
                multiplier: '100',
                currency: 'USD',
                provider,
                providerId:
                  provider === 'alpaca'
                    ? optionSymbol(sym, t.optionExpiry, strike, t.optionType)
                    : '',
                expiry: t.optionExpiry,
                strike,
                optionType: t.optionType,
              };
            } catch {
              missingFields.push('option contract');
            }
          }
        } else {
          if (!sym) missingFields.push('symbol');
          else
            instrument = {
              id: `${t.type}:${provider}:${sym}`,
              label: sym,
              kind: t.type,
              multiplier: '1',
              currency: 'USD',
              provider,
              providerId: provider === 'alpaca' ? sym : '',
            };
        }
        const quantity =
          t.quantity !== null && t.quantity > 0
            ? new Decimal(t.quantity).toFixed()
            : t.stake !== null && t.price !== null && t.price > 0 && t.type !== 'option'
              ? new Decimal(t.stake).div(t.price).toDecimalPlaces(8, Decimal.ROUND_DOWN).toFixed()
              : '';
        const price =
          t.price !== null && t.price >= 0
            ? new Decimal(t.price).toFixed()
            : t.stake !== null && t.quantity !== null && t.quantity > 0 && t.type !== 'option'
              ? new Decimal(t.stake).div(t.quantity).toDecimalPlaces(4).toFixed()
              : '';
        if (!quantity) missingFields.push('quantity');
        if (!price) missingFields.push('price');

        let maxSellQuantity: string | null = null;
        if (action === 'sell') {
          const held = context.holdings.find((h) => {
            if (instrument && h.instrument.id === instrument.id) return true;
            if (t.type === 'option') {
              return (
                h.instrument.kind === 'option' &&
                !!instrument?.providerId &&
                h.instrument.providerId === instrument.providerId
              );
            }
            // Cross-match stock and ETF holdings by symbol (Finding 19).
            return (
              (h.instrument.kind === 'stock' || h.instrument.kind === 'etf') &&
              (h.instrument.providerId.toUpperCase() === sym ||
                h.instrument.label.toUpperCase() === sym)
            );
          });
          if (held && new Decimal(held.quantity).gt(0)) {
            instrument = held.instrument;
            const heldQty = new Decimal(held.quantity);
            maxSellQuantity = heldQty.toFixed();
            if (quantity && new Decimal(quantity).gt(heldQty)) {
              warnings.push(
                `You only hold ${heldQty.toFixed()} — reduce the quantity before posting.`,
              );
            }
          } else {
            maxSellQuantity = '0';
            warnings.push('No matching open holding found to sell.');
          }
        }

        if (isDuplicate(instrument?.id, quantity, action))
          warnings.push('A trade with the same contract and quantity is already on the tape.');

        const sellExceeded =
          maxSellQuantity !== null &&
          (maxSellQuantity === '0' || (!!quantity && new Decimal(quantity).gt(maxSellQuantity)));

        cards.push({
          id: `card-${idx}`,
          selected:
            !alreadyDecided &&
            !t.bonusBet &&
            !sellExceeded &&
            !warnings.some((w) => w.includes('already on the tape')) &&
            !!instrument &&
            missingFields.length === 0,
          action,
          kind: t.type,
          platform,
          bet: null,
          eventSummary: null,
          matchQuality: instrument ? 'exact' : 'none',
          closestNote: null,
          instrument,
          quantity,
          price,
          fee,
          leverage: '',
          stake: t.stake !== null ? String(t.stake) : '',
          payout: '',
          odds: '',
          executedAt,
          executedLocal,
          maxSellQuantity,
          livePrice: null,
          liveSource: provider === 'alpaca' ? 'Alpaca' : null,
          status: t.status,
          bonusBet: t.bonusBet,
          alreadyDecided,
          warnings,
          missingFields,
          legs: [],
          alternatives: [],
          prefill: {
            kind: t.type,
            symbol: sym,
            side: action,
            price,
            quantity,
            platform,
            ...(t.optionExpiry ? { optionExpiry: t.optionExpiry } : {}),
            ...(t.optionStrike !== null ? { optionStrike: String(t.optionStrike) } : {}),
            ...(t.optionType ? { optionType: t.optionType } : {}),
          },
        });
        continue;
      }

      // --- Crypto & Crypto Perps (Coinbase) ---
      if (t.type === 'crypto' || t.type === 'perp') {
        const sym = (t.symbol || '')
          .toUpperCase()
          .replace(/[^A-Z0-9-]/g, '')
          .replace(/-USD$/, '');
        let instrument: Instrument | null = null;
        let livePrice: string | null = null;
        let liveSource: string | null = null;

        if (t.type === 'perp') {
          try {
            const products = await futuresProducts();
            const p = products.find(
              (x: { id: string; base: string; label: string; multiplier: string }) =>
                x.id.toUpperCase() === (t.symbol || '').toUpperCase() ||
                x.base.toUpperCase() === sym,
            );
            if (p) {
              instrument = {
                id: `perp:coinbase:${p.id}`,
                label: p.label,
                kind: 'perp',
                multiplier: p.multiplier,
                currency: 'USD',
                provider: 'coinbase',
                providerId: p.id,
              };
              liveSource = 'Coinbase futures';
            }
          } catch {
            warnings.push('Could not load Coinbase futures list.');
          }
          if (!instrument) missingFields.push('futures contract');
          if (action === 'buy') {
            missingFields.push('leverage');
            warnings.push(
              'Perpetual futures require leverage or opening margin. Enter leverage below or use Enter by hand.',
            );
          }
        } else {
          const spot = sym ? await checkCoinbaseSpot(sym, cbReq, signal) : null;
          if (spot) {
            instrument = {
              id: `crypto:coinbase:${spot.pair}`,
              label: spot.pair,
              kind: 'crypto',
              multiplier: '1',
              currency: 'USD',
              provider: 'coinbase',
              providerId: spot.pair,
            };
            livePrice = spot.price;
            liveSource = 'Coinbase';
          } else if (sym) {
            instrument = {
              id: `crypto:manual:${sym}`,
              label: sym,
              kind: 'crypto',
              multiplier: '1',
              currency: 'USD',
              provider: 'manual',
              providerId: '',
            };
            warnings.push(`${sym} was not found on Coinbase; it will need manual pricing.`);
          } else {
            missingFields.push('symbol');
          }
        }
        const quantity =
          t.quantity !== null && t.quantity > 0
            ? new Decimal(t.quantity).toFixed()
            : t.stake !== null && t.price !== null && t.price > 0
              ? new Decimal(t.stake).div(t.price).toDecimalPlaces(8, Decimal.ROUND_DOWN).toFixed()
              : '';
        // Never silently guess entry price from live spot when screenshot omitted price (Finding 10).
        const price =
          t.price !== null && t.price >= 0
            ? new Decimal(t.price).toFixed()
            : t.stake !== null && t.quantity !== null && t.quantity > 0
              ? new Decimal(t.stake).div(t.quantity).toDecimalPlaces(4).toFixed()
              : '';
        if (!quantity) missingFields.push('quantity');
        if (!price) missingFields.push('price');

        let maxSellQuantity: string | null = null;
        if (action === 'sell') {
          const held = context.holdings.find(
            (h) =>
              (instrument && h.instrument.id === instrument.id) ||
              (h.instrument.kind === t.type &&
                (h.instrument.providerId.toUpperCase() === `${sym}-USD` ||
                  h.instrument.providerId.toUpperCase() === sym ||
                  h.instrument.label.toUpperCase() === `${sym}-USD`)),
          );
          if (held && new Decimal(held.quantity).gt(0)) {
            instrument = held.instrument;
            const heldQty = new Decimal(held.quantity);
            maxSellQuantity = heldQty.toFixed();
            if (quantity && new Decimal(quantity).gt(heldQty)) {
              warnings.push(
                `You only hold ${heldQty.toFixed()} — reduce the quantity before posting.`,
              );
            }
          } else {
            maxSellQuantity = '0';
            warnings.push('No matching open holding found to sell.');
          }
        }

        if (isDuplicate(instrument?.id, quantity, action))
          warnings.push('A trade with the same contract and quantity is already on the tape.');

        const sellExceeded =
          maxSellQuantity !== null &&
          (maxSellQuantity === '0' || (!!quantity && new Decimal(quantity).gt(maxSellQuantity)));

        cards.push({
          id: `card-${idx}`,
          selected:
            !alreadyDecided &&
            !t.bonusBet &&
            !sellExceeded &&
            !warnings.some((w) => w.includes('already on the tape')) &&
            !!instrument &&
            missingFields.length === 0,
          action,
          kind: t.type,
          platform,
          bet: null,
          eventSummary: null,
          matchQuality: instrument ? 'exact' : 'none',
          closestNote: null,
          instrument,
          quantity,
          price,
          fee,
          leverage: '',
          stake: t.stake !== null ? String(t.stake) : '',
          payout: '',
          odds: '',
          executedAt,
          executedLocal,
          maxSellQuantity,
          livePrice,
          liveSource,
          status: t.status,
          bonusBet: t.bonusBet,
          alreadyDecided,
          warnings,
          missingFields,
          legs: [],
          alternatives: [],
          prefill: {
            kind: t.type,
            symbol: instrument?.providerId || sym,
            side: action,
            price,
            quantity,
            platform,
          },
        });
        continue;
      }

      // --- Kalshi predictions, sportsbook single bets, and parlays ---
      const jobs = kalshiJobsByTrade.get(idx) ?? [];
      const matchedLegs: MatchedLegResult[] = jobs.map(
        (j) => j.result ?? emptyLegResult(j.betText, j.alts),
      );
      const isParlay = t.type === 'parlay' || matchedLegs.length >= 2;

      // Derive quantity & price (never use betToContracts for a cash-out — cash-outs use the held quantity!).
      let quantity = '';
      let price = '';
      const totalPayout =
        t.payout !== null && t.payout > 0
          ? t.payout
          : t.stake !== null && t.toWin !== null && t.toWin > 0
            ? Number(new Decimal(t.stake).plus(t.toWin).toFixed(2))
            : null;

      if (!isCashOut) {
        if (t.type === 'prediction' && t.quantity !== null && t.quantity > 0 && t.price !== null) {
          quantity = new Decimal(t.quantity).toFixed();
          const rawP = new Decimal(t.price);
          price = (rawP.gt(1) ? rawP.div(100) : rawP).toDecimalPlaces(12).toFixed();
        } else if (t.stake !== null && t.stake > 0 && (totalPayout !== null || t.odds !== null)) {
          // Check consistency between payout and odds when both are shown (Finding 8).
          if (totalPayout !== null && t.odds !== null) {
            try {
              const expected = americanOddsPayout(t.stake, t.odds).toNumber();
              if (Math.abs(totalPayout - expected) > Math.max(0.05, expected * 0.015)) {
                warnings.push(
                  `Payout ($${totalPayout.toFixed(2)}) does not match $${t.stake.toFixed(2)} at ${t.odds > 0 ? '+' : ''}${t.odds} (expected ~$${expected.toFixed(2)}). Check whether net winnings were read as total payout.`,
                );
              }
            } catch {
              // ignore invalid odds value
            }
          }
          try {
            const sized = betToContracts({ stake: t.stake, payout: totalPayout, odds: t.odds });
            quantity = sized.quantity;
            price = sized.price;
          } catch {
            warnings.push('Check stake, odds, and payout — they do not match.');
          }
        } else if (t.quantity !== null && t.quantity > 0 && t.price !== null) {
          quantity = new Decimal(t.quantity).toFixed();
          const rawP = new Decimal(t.price);
          price = (rawP.gt(1) ? rawP.div(100) : rawP).toDecimalPlaces(12).toFixed();
        } else if (t.stake !== null && t.stake > 0 && t.price !== null && t.price > 0) {
          const rawP = new Decimal(t.price);
          const p = rawP.gt(1) ? rawP.div(100) : rawP;
          if (p.gt(0) && p.lte(1)) {
            price = p.toDecimalPlaces(12).toFixed();
            quantity = new Decimal(t.stake).div(p).toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed();
          }
        }
      }

      // Build instrument (ordinary Kalshi contract for single non-tie; leg instrument for parlay or whole-number tie).
      let instrument: Instrument | null = null;
      let matchQuality: MatchQuality = 'none';
      let closestNote: string | null = null;
      let livePrice: string | null = null;
      // Always preserve what was read so review cards (whole-number, unmatched, hand-picked) show the real bet!
      let betNote: string | null = isParlay
        ? t.exactWording || `${matchedLegs.length}-leg parlay`
        : matchedLegs[0]?.bet || t.exactWording || null;

      if (matchedLegs.length === 1 && matchedLegs[0].ticker && matchedLegs[0].outcome) {
        const m = matchedLegs[0];
        const mTicker = m.ticker!;
        const mOutcome = m.outcome!;
        matchQuality = m.matchQuality;
        closestNote = m.closestNote;
        livePrice = mOutcome === 'no' ? m.noAsk || m.noBid : m.yesAsk || m.yesBid;
        if (m.tie) {
          const stakeBack = price || '0.5';
          instrument = buildLegInstrument({
            legs: [
              {
                ticker: mTicker,
                outcome: mOutcome,
                bet: m.bet,
                tie: { ticker: m.tie.ticker, outcome: m.tie.outcome },
              },
            ],
            stakeBack,
            label: `${m.bet} · ${m.title || mTicker}`.slice(0, 140),
          });
        } else {
          instrument = {
            id: `kalshi:${mTicker}:${mOutcome}`,
            label: (m.title || mTicker).slice(0, 140),
            kind: 'prediction',
            multiplier: '1',
            currency: 'USD',
            provider: 'kalshi',
            providerId: mTicker,
            outcome: mOutcome,
          };
        }
        if (!isCashOut) {
          const sideWarn = sideLooksWrong(mOutcome, price, m.yesAsk, m.noAsk);
          if (sideWarn) warnings.push(sideWarn);
        }
        if (m.warningNote) {
          warnings.push(m.warningNote);
        } else if (m.ambiguousGame) {
          warnings.push(
            'Multiple open games match this bet (no date shown). Confirm the game and date before posting.',
          );
        } else if (matchQuality === 'check') {
          warnings.push(
            'Could not verify every detail automatically. Check this contract before posting.',
          );
        }
      } else if (matchedLegs.length >= 2 && matchedLegs.every((m) => !!m.ticker && !!m.outcome)) {
        const legs: KalshiLeg[] = matchedLegs.map((m) => ({
          ticker: m.ticker!,
          outcome: m.outcome!,
          bet: m.bet,
          ...(m.tie ? { tie: { ticker: m.tie.ticker, outcome: m.tie.outcome } } : {}),
        }));
        const distinctKeys = new Set(legs.map((l) => `${l.ticker}:${l.outcome}`));
        if (distinctKeys.size !== legs.length) {
          warnings.push(
            'Two parlay legs matched the same Kalshi contract. Choose another contract.',
          );
        }
        instrument = buildLegInstrument({ legs });
        const legNotes = [
          ...new Set(matchedLegs.map((m) => m.warningNote).filter(Boolean)),
        ] as string[];
        if (legNotes.length || matchedLegs.some((m) => m.ambiguousGame)) {
          matchQuality = 'check';
          if (legNotes.length) {
            warnings.push(...legNotes);
          } else {
            warnings.push(
              'Multiple open games match one or more legs (no date shown). Confirm the games and dates before posting.',
            );
          }
        } else if (matchedLegs.some((m) => m.matchQuality === 'check')) {
          matchQuality = 'check';
          warnings.push(
            'One or more parlay legs could not be fully verified. Check every leg before posting.',
          );
        } else {
          matchQuality = matchedLegs.some((m) => m.matchQuality === 'closest')
            ? 'closest'
            : 'exact';
        }
        closestNote =
          matchedLegs
            .map((m) => m.closestNote)
            .filter(Boolean)
            .join('; ') || null;
        const legPrices = matchedLegs.map((m) =>
          m.outcome === 'no' ? m.noAsk || m.noBid : m.yesAsk || m.yesBid,
        );
        if (legPrices.every(Boolean)) {
          livePrice = legPrices
            .reduce((acc, p) => acc.mul(p!), new Decimal(1))
            .toDecimalPlaces(4)
            .toFixed();
        }
      } else {
        matchQuality = 'none';
        if (!alreadyDecided) missingFields.push('contract');
        const hadKalshiError = matchedLegs.some((m) => m.kalshiError);
        warnings.push(
          hadKalshiError
            ? 'Could not reach Kalshi right now. Try again in a moment or choose a contract below.'
            : matchedLegs.length > 1
              ? 'One or more parlay legs had no matching Kalshi contract. Choose a contract for each leg.'
              : 'No matching Kalshi contract found. Choose one below or enter by hand.',
        );
      }

      // Sells and cash-outs must match an open holding the player holds (Findings 7, 9, 10).
      let maxSellQuantity: string | null = null;
      if (action === 'sell') {
        const legSig = instrument?.legs?.length
          ? JSON.stringify(canonicalLegs(instrument.legs))
          : null;
        const matchingHoldings = context.holdings.filter(
          (h) =>
            new Decimal(h.quantity).gt(0) &&
            ((instrument && h.instrument.id === instrument.id) ||
              (legSig &&
                h.instrument.legs?.length &&
                JSON.stringify(canonicalLegs(h.instrument.legs)) === legSig) ||
              (matchedLegs.length === 1 &&
                matchedLegs[0].ticker &&
                h.instrument.providerId === matchedLegs[0].ticker &&
                h.instrument.outcome === matchedLegs[0].outcome)),
        );
        if (matchingHoldings.length > 1) {
          warnings.push(
            'You hold more than one open ticket on these same legs at different entry prices. Check which one you are closing.',
          );
        }
        const held = matchingHoldings[0];
        if (held) {
          instrument = held.instrument;
          const heldQty = new Decimal(held.quantity);
          maxSellQuantity = heldQty.toFixed();
          if (isCashOut) {
            // A full cash-out closes the entire held quantity at cash-out dollars / held contracts!
            quantity = heldQty.toFixed();
            const cashOutDollars = t.payout !== null && t.payout > 0 ? t.payout : null;
            if (cashOutDollars !== null) {
              const unit = new Decimal(cashOutDollars).div(heldQty);
              if (unit.gt(1)) {
                warnings.push(
                  `Cash-out amount ($${cashOutDollars.toFixed(2)}) exceeds held payout ($${heldQty.toFixed(2)}). Check the amount.`,
                );
                price = '';
              } else {
                price = unit.toDecimalPlaces(12).toFixed();
              }
            }
          } else {
            if (!quantity) quantity = heldQty.toFixed();
            if (new Decimal(quantity).gt(heldQty)) {
              warnings.push(
                `You only hold ${heldQty.toFixed()} contracts — reduce the quantity before posting.`,
              );
            }
          }
        } else {
          maxSellQuantity = '0';
          if (isCashOut) {
            alreadyDecided = true;
            warnings.push('This bet is already cashed out and does not match an open position.');
          } else {
            warnings.push('No matching open holding found to sell.');
          }
        }
      }

      if (!quantity) missingFields.push('quantity');
      if (!price) missingFields.push('price');

      if (isDuplicate(instrument?.id, quantity, action))
        warnings.push('A trade with the same contract and quantity is already on the tape.');

      const sellExceeded =
        maxSellQuantity !== null &&
        (maxSellQuantity === '0' || (!!quantity && new Decimal(quantity).gt(maxSellQuantity)));
      const hasBlockingWarning = warnings.some(
        (w) =>
          w.includes('already on the tape') ||
          w.includes('No matching open holding') ||
          w.includes('same Kalshi contract') ||
          w.includes('You only hold') ||
          w.includes('does not match') ||
          w.includes('exceeds held payout') ||
          w.includes('Could not verify') ||
          w.includes('could not be fully verified') ||
          w.includes('Multiple open games') ||
          w.includes('more than one open ticket') ||
          w.includes('Slip date (') ||
          w.includes('partial game list') ||
          w.includes('Could not reach Kalshi'),
      );

      cards.push({
        id: `card-${idx}`,
        selected:
          !alreadyDecided &&
          !t.bonusBet &&
          !sellExceeded &&
          matchQuality !== 'check' &&
          matchQuality !== 'none' &&
          !hasBlockingWarning &&
          !!instrument &&
          missingFields.length === 0,
        action,
        kind: 'prediction',
        platform,
        bet: betNote,
        eventSummary: matchedLegs.length === 1 ? matchedLegs[0].eventSummary : null,
        matchQuality,
        closestNote,
        instrument,
        quantity,
        price,
        fee,
        leverage: '',
        stake: t.stake !== null ? String(t.stake) : '',
        payout: totalPayout !== null ? String(totalPayout) : '',
        odds: t.odds !== null ? (t.odds > 0 ? `+${t.odds}` : String(t.odds)) : '',
        executedAt,
        executedLocal,
        maxSellQuantity,
        livePrice,
        liveSource: instrument ? 'Kalshi' : null,
        status: t.status,
        bonusBet: t.bonusBet,
        alreadyDecided,
        warnings,
        missingFields,
        legs: matchedLegs,
        alternatives: matchedLegs.length === 1 ? matchedLegs[0].alternatives : [],
        prefill: {
          kind: 'prediction',
          symbol: matchedLegs[0]?.ticker || t.symbol || '',
          side: action,
          price,
          quantity,
          platform,
        },
      });
    }

    return cards;
  } finally {
    clearTimeout(deadlineTimer);
  }
}
