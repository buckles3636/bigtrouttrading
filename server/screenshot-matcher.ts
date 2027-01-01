import Decimal from 'decimal.js';
import { canonicalLegs, optionSymbol, type KalshiLeg } from '../shared/instruments.ts';
import { platformName } from '../shared/platforms.ts';
import {
  isReady,
  sideLooksWrong,
  type MatchedLeg,
  type MatchQuality,
  type ReviewCard,
} from '../shared/review-card.ts';
import { betToContracts } from '../shared/trade-entry.ts';
import { futuresProducts } from './coinbase-futures.ts';
import {
  candidatePlayerText,
  findKalshiCandidates,
  isGameBet,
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
  pickCandidateContracts,
  type CandidateSummary,
  type ExtractedLeg,
  type ExtractedTrade,
  type OpenAIOptions,
} from './screenshot-ai.ts';
import { isCancelled, isCashedOut, isDecided, readOrder, readSide } from './screenshot-evidence.ts';
import { payoutFitsOdds, readUnits } from './screenshot-amounts.ts';
import { parseExtractedTime, readDate } from './screenshot-time.ts';
import {
  hasSecondCondition,
  headerPeriod,
  readWording,
  unknownWords,
} from './screenshot-wording.ts';

export type LineChoice = {
  main: KalshiCandidate;
  tie: KalshiCandidate | null;
  matchQuality: Exclude<MatchQuality, 'none'>;
  closestNote: string | null;
};

const isIntegerLine = (n: number) => Math.abs(n - Math.round(n)) < 1e-9;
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

type Card = ReviewCard<Instrument>;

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

function emptyLegResult(bet: string, alternatives: ReturnType<typeof toAlt>[] = []): MatchedLeg {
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

function contractResult(
  bet: string,
  choice: LineChoice,
  outcome: 'yes' | 'no',
  alternatives: ReturnType<typeof toAlt>[],
): MatchedLeg {
  const { main, tie } = choice;
  return {
    bet,
    matchQuality: main.ambiguousGame ? 'check' : choice.matchQuality,
    closestNote: choice.closestNote,
    ticker: main.ticker,
    outcome,
    title: main.title || main.yesLabel,
    eventSummary: formatEventSummary(main),
    ambiguousGame: main.ambiguousGame,
    warningNote: main.warningNote,
    yesAsk: main.yesAsk,
    noAsk: main.noAsk,
    yesBid: main.yesBid,
    noBid: main.noBid,
    tie: tie ? { ticker: tie.ticker, outcome, title: tie.title || tie.yesLabel } : null,
    alternatives,
  };
}

const only = (main: KalshiCandidate): LineChoice => ({
  main,
  tie: null,
  matchQuality: 'exact',
  closestNote: null,
});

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
  const hasWinsBy = /\bwins?\s+(?:.{0,20}\s)?by\b/.test(w);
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
): { choice: LineChoice; outcome: 'yes' | 'no' } | null {
  if (!candidates.length) return null;

  // 1. Direct Kalshi ticker match.
  if (leg.symbol) {
    const sym = leg.symbol.trim().toUpperCase();
    const direct = candidates.find((c) => c.ticker === sym);
    if (direct && (leg.side === 'yes' || leg.side === 'no')) {
      return { choice: only(direct), outcome: leg.side };
    }
  }

  // Ensure all deterministic game matches operate on ONE event (never a mixed pool of two games).
  const eventTickers = new Set(candidates.map((c) => c.eventTicker).filter(Boolean));

  const spec = deriveLineSpec(leg);
  const checked = (choice: LineChoice): LineChoice =>
    spec.uncertain ? { ...choice, matchQuality: 'check' } : choice;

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
        if (picked) return { choice: checked(picked), outcome: spec.outcome };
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
      if (picked) return { choice: checked(picked), outcome: spec.outcome };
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
      return { choice: only(teamMatches[0]), outcome: leg.side === 'no' ? 'no' : 'yes' };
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
 * Checks an AI pick for a bet that is not on one game (futures, politics, economics, crypto prices).
 * Code rejects a wrong side, year, month or option; what is left always needs the player's check.
 */
function verifyAiPick(
  leg: ExtractedLeg,
  betText: string,
  picked: { ticker: string | null; outcome: 'yes' | 'no' | null },
  candidates: readonly KalshiCandidate[],
  alts: ReturnType<typeof toAlt>[],
): MatchedLeg {
  const chosen = candidates.find((c) => c.ticker === picked.ticker);
  const spec = deriveLineSpec(leg);
  if (!chosen || !picked.outcome) return emptyLegResult(betText, alts);
  if (!spec.uncertain && spec.outcome && picked.outcome !== spec.outcome)
    return emptyLegResult(betText, alts);

  const wording = leg.exactWording || '';
  const contractText = `${chosen.eventTitle} ${chosen.title} ${chosen.yesLabel} ${chosen.ticker}`;
  const contradicts = (shown: string[], contract: string[]) =>
    shown.length > 0 && contract.length > 0 && !shown.some((x) => contract.includes(x));
  const words = significantWords(leg.pickedTeamOrPlayer ?? '');
  if (
    contradicts(extractYears(wording), extractYears(contractText, chosen.eventTicker)) ||
    contradicts(
      extractMonths(wording),
      extractMonths(`${chosen.eventTitle} ${chosen.title} ${chosen.eventTicker}`),
    ) ||
    (words.length > 0 &&
      !candidateMatchesTeam(chosen, leg.pickedTeamOrPlayer!, leg.league) &&
      !words.some((w) => normText(contractText).includes(w)))
  )
    return emptyLegResult(betText, alts);

  const line =
    leg.line !== null &&
    selectLineCandidate(
      candidates.filter(
        (c) => c.eventTicker === chosen.eventTicker && marketTeamKey(c) === marketTeamKey(chosen),
      ),
      Math.abs(leg.line),
      picked.outcome,
      betText,
    );
  const choice = line ? { ...line, tie: null } : only(chosen);
  return contractResult(betText, { ...choice, matchQuality: 'check' }, picked.outcome, alts);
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

/** The contracts offered under "Choose another contract", the likeliest first. */
function choices(leg: ExtractedLeg, candidates: readonly KalshiCandidate[]) {
  const pick = leg.pickedTeamOrPlayer;
  const surname = normText(pick ?? '')
    .split(' ')
    .at(-1)!;
  const isOther = (c: KalshiCandidate) =>
    leg.market === 'player_stat'
      ? !normText(candidatePlayerText(c)).split(' ').includes(surname)
      : leg.market === 'team_total' && !!pick && !candidateMatchesTeam(c, pick, leg.league);
  const distance = (c: KalshiCandidate) =>
    leg.line === null || c.floorStrike === null ? 0 : Math.abs(c.floorStrike - Math.abs(leg.line));
  return [...candidates]
    .sort((a, b) => Number(isOther(a)) - Number(isOther(b)) || distance(a) - distance(b))
    .slice(0, 12)
    .map(toAlt);
}

type LegJob = {
  leg: ExtractedLeg;
  /** An event contract with a YES or NO side, not a sportsbook bet. */
  isContract: boolean;
  /** The day of the trade, which the reader may have taken for the day of the game. */
  tradedOn?: string | null;
  /** Without a printed date, only the next game of a bet placed today is certain to be the right one. */
  tradedToday?: boolean;
};

const doubt = (candidates: readonly KalshiCandidate[], warningNote: string) =>
  candidates.map((c) => ({ ...c, ambiguousGame: true, warningNote: c.warningNote ?? warningNote }));

/** Whether the nearest open line is too far from the bet to follow it without the player's check. */
function isFarOff(leg: ExtractedLeg, { eventTicker, floorStrike }: KalshiCandidate): boolean {
  const line = Math.abs(leg.line!);
  const isHighScoring = /^KX(?:NFL|W?NBA|NCAA)/.test(eventTicker);
  const limit =
    leg.market === 'player_stat'
      ? Math.max(0.5, line * 0.04)
      : !isHighScoring
        ? 0.5
        : parsePeriod(leg.period)
          ? 1
          : leg.market === 'total'
            ? 3
            : 2;
  return Math.abs(floorStrike! - line) > limit;
}

/** Finds the Kalshi contract each bet follows. AI helps only where no single game decides it. */
export async function matchKalshiLegs(
  jobs: readonly LegJob[],
  deps: KalshiSearchDeps & { openai?: OpenAIOptions; deadlineMs?: number } = {},
): Promise<MatchedLeg[]> {
  const remainingMs = () => (deps.deadlineMs ?? Infinity) - Date.now();
  const results: MatchedLeg[] = [];
  const undecided: {
    index: number;
    leg: ExtractedLeg;
    bet: string;
    candidates: KalshiCandidate[];
  }[] = [];

  await parallelLimit(
    [...jobs.entries()],
    4,
    async ([index, { leg: raw, isContract, tradedOn, tradedToday }]) => {
      const leg = readWording(raw, isContract);
      const { side, certain: sideCertain } = readSide(leg);
      leg.side = isContract ? (side ?? 'yes') : null;
      const bet = describeExtractedLeg(leg);
      const status: KalshiSearchStatus = { kalshiError: false, partial: false };
      const search = async (wanted: ExtractedLeg) =>
        deps.signal?.aborted || remainingMs() < 100
          ? []
          : findKalshiCandidates(wanted, { ...deps, status });
      let candidates = await search(leg);
      if (
        !candidates.length &&
        leg.eventDate &&
        leg.eventDate === tradedOn &&
        !status.kalshiError
      ) {
        const warningNote = `No open game on ${leg.eventDate}, the day of the trade. Confirm the game and its date.`;
        candidates = doubt(await search({ ...leg, eventDate: null }), warningNote);
      } else if (isGameBet(leg) && !leg.eventDate && !tradedToday) {
        // A printed ticker names the game as well.
        if (!candidates.some((c) => c.ticker === leg.symbol?.toUpperCase()))
          candidates = doubt(
            candidates,
            'The date of the game is not on the screenshot. Confirm the game and its date.',
          );
      }
      results[index] = emptyLegResult(bet, choices(leg, candidates));
      if (!candidates.length) {
        if (status.kalshiError || deps.signal?.aborted) results[index].kalshiError = true;
        return;
      }
      const found = matchKalshiDeterministically(leg, candidates);
      if (found) {
        const { choice, outcome } = found;
        // A contract slip names one exact contract with its side; anything less was misread or closed.
        if (isContract && (!sideCertain || choice.tie || choice.matchQuality === 'closest')) {
          choice.matchQuality = 'check';
          choice.tie = null;
        }
        if (choice.matchQuality === 'closest' && isFarOff(leg, choice.main))
          choice.matchQuality = 'check';
        const unknown = unknownWords(leg);
        const period = headerPeriod(leg);
        if (period) unknown.push(period);
        const isJoined = hasSecondCondition(leg);
        if (unknown.length || isJoined) choice.matchQuality = 'check';
        results[index] = contractResult(bet, choice, outcome, results[index].alternatives);
        if (isContract && !sideCertain)
          results[index].warningNote ??= leg.sideWords
            ? `The screenshot says "${leg.sideWords}". Check whether this is YES or NO.`
            : 'The screenshot does not show whether this is YES or NO. Choose the contract and side.';
        if (isJoined)
          results[index].warningNote ??=
            'The screenshot shows more than this one bet. Check that the contract covers all of it.';
        if (unknown.length)
          results[index].warningNote ??=
            `The screenshot also says "${unknown.join(' ')}". Check that this is the same bet.`;
      } else if (!isGameBet(leg)) undecided.push({ index, leg, bet, candidates });
    },
  );

  for (let i = 0; i < Math.min(undecided.length, MAX_PICK_CALLS * PICK_BATCH_SIZE);) {
    const batch = undecided.slice(i, (i += PICK_BATCH_SIZE));
    if (deps.signal?.aborted || remainingMs() < 4000) break;
    const picks = await pickCandidateContracts(
      batch.map((u) => ({
        id: String(u.index),
        bet: u.leg,
        candidates: u.candidates.map(toSummary),
      })),
      {
        ...deps.openai,
        signal: deps.signal,
        ...(deps.deadlineMs ? { timeoutMs: remainingMs() } : {}),
      },
    ).catch(() => null);
    for (const u of picks ? batch : []) {
      const pick = picks!.get(String(u.index));
      const alts = results[u.index].alternatives;
      if (pick) results[u.index] = verifyAiPick(u.leg, u.bet, pick, u.candidates, alts);
    }
  }
  return results;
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

const dayInNewYork = (ms: number) =>
  new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

const ownTeams = (leg: ExtractedLeg) =>
  leg.teamsOrPlayer.filter((n) => leg.market !== 'player_stat' || n !== leg.pickedTeamOrPlayer)
    .length;

const PARLAY = /parlay|same[\s-]?game|\bsgpx?\b|\bcombo\b|teaser|round robin|accumulator/i;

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
    now?: number;
  } = {},
): Promise<Card[]> {
  const cards: Card[] = [];
  const cbReq = deps.coinbaseRequest ?? deps.request ?? fetch;
  const deadline = deps.deadlineMs ?? Date.now() + 45_000;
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

    const isContractTrade = (t: ExtractedTrade) =>
      t.type === 'prediction' ||
      /kalshi|robinhood/i.test(t.app ?? '') ||
      (t.side !== null && t.odds === null);

    const jobs: (LegJob & { trade: number })[] = trades.flatMap((t, trade) => {
      if (['stock', 'etf', 'option', 'crypto', 'perp'].includes(t.type)) return [];
      const isContract = isContractTrade(t);
      const tradedOn = readDate(t.time ?? '');
      const { executedAt, executedLocal } = parseExtractedTime(t.time);
      const today = dayInNewYork(deps.now ?? Date.now());
      const tradedToday =
        (executedAt ? dayInNewYork(Date.parse(executedAt)) : executedLocal?.slice(0, 10)) === today;
      if (t.type !== 'parlay' && t.legs.length < 2)
        return [{ trade, isContract, tradedOn, tradedToday, leg: t }];
      const parent = readWording(t, false);
      return t.legs.map((leg) => ({
        trade,
        isContract,
        tradedOn,
        tradedToday,
        leg: {
          ...leg,
          league: leg.league ?? parent.league,
          eventDate: leg.eventDate ?? t.eventDate,
          game: leg.game ?? (ownTeams(leg) >= 2 ? null : t.game),
          teamsOrPlayer:
            ownTeams(leg) >= 2
              ? leg.teamsOrPlayer
              : [...new Set([...leg.teamsOrPlayer, ...t.teamsOrPlayer])],
        },
      }));
    });
    const matches = await matchKalshiLegs(jobs, { ...deps, signal, deadlineMs: deadline });

    for (let idx = 0; idx < trades.length; idx++) {
      const t = trades[idx];
      const isBet = !['stock', 'etf', 'option', 'crypto', 'perp'].includes(t.type);
      const isContract = isBet && isContractTrade(t);
      // A sportsbook has no sell order: closing a bet there is a cash-out.
      const isCashOut =
        isCashedOut(t) || (isBet && !isContract && t.action === 'sell' && !t.status);
      const action: 'buy' | 'sell' = t.action === 'sell' || isCashOut ? 'sell' : 'buy';
      let alreadyDecided = isBet && isDecided(t);
      const warnings: string[] = [];
      const matchWarnings: string[] = [];
      const missingFields: string[] = [];
      const platform = platformName(t.app ?? '');
      if (!platform) missingFields.push('platform');
      const fee = t.fee !== null && t.fee >= 0 ? new Decimal(t.fee).toFixed() : '0';
      const { executedAt, executedLocal } = parseExtractedTime(t.time);
      if (!executedAt && !executedLocal) missingFields.push('time');

      if (alreadyDecided)
        warnings.push(
          `This bet is already ${t.status === 'won' || t.status === 'lost' ? t.status : 'decided'}. Decided bets cannot be added from a screenshot.`,
        );
      if (t.bonusBet)
        warnings.push('Marked as a bonus or free bet. Check whether it counts under the rules.');
      const order = !isBet || isContract ? readOrder(t) : null;
      if (order?.warning && !alreadyDecided) warnings.push(order.warning);
      else if (!order && isCancelled(t)) warnings.push('This bet was cancelled or voided.');

      // In a plain list of holdings the reader may take the ticker for the picked option.
      const pick = t.pickedTeamOrPlayer ?? '';
      const ticker = t.symbol ?? (/^[A-Z]{1,5}([.-][A-Z]{1,4})?$/.test(pick) ? pick : '');

      // --- Stocks, ETFs, Options (Alpaca) ---
      if (t.type === 'stock' || t.type === 'etf' || t.type === 'option') {
        const sym = ticker.toUpperCase().replace(/[^A-Z0-9.]/g, '');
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
        const { quantity, price, warning } = readUnits(
          { ...t, quantity: order!.quantity },
          { multiplier: t.type === 'option' ? 100 : 1, filled: order!.filled },
        );
        if (warning) warnings.push(warning);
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
            maxSellQuantity = new Decimal(held.quantity).toFixed();
          } else {
            maxSellQuantity = '0';
          }
        }

        if (isDuplicate(instrument?.id, quantity, action))
          warnings.push('A trade with the same contract and quantity is already on the tape.');

        cards.push({
          id: `card-${idx}`,
          selected: false,
          action,
          kind: t.type,
          platform,
          sportsbook: false,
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
          matchWarnings,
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
        const sym = ticker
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
                x.id.toUpperCase() === ticker.toUpperCase() || x.base.toUpperCase() === sym,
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
        // Perpetuals can have a contract size, so their total is not comparable here.
        const { quantity, price, warning } = readUnits(
          { ...t, quantity: order!.quantity, stake: t.type === 'perp' ? null : t.stake },
          { filled: order!.filled },
        );
        if (warning) warnings.push(warning);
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
            maxSellQuantity = new Decimal(held.quantity).toFixed();
          } else {
            maxSellQuantity = '0';
          }
        }

        if (isDuplicate(instrument?.id, quantity, action))
          warnings.push('A trade with the same contract and quantity is already on the tape.');

        cards.push({
          id: `card-${idx}`,
          selected: false,
          action,
          kind: t.type,
          platform,
          sportsbook: false,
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
          matchWarnings,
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
      const matchedLegs = matches.filter((_, i) => jobs[i].trade === idx);
      const isParlay =
        t.type === 'parlay' || matchedLegs.length >= 2 || PARLAY.test(t.exactWording ?? '');

      // Sportsbook bets become contracts from stake and payout; event contracts show both themselves.
      // A cash-out is sized by the held position further down.
      let quantity = '';
      let price = '';
      const amountWarnings: string[] = [];
      const toPay =
        t.payout ??
        (t.stake !== null && t.toWin ? new Decimal(t.stake).plus(t.toWin).toNumber() : null);
      if (!isCashOut) {
        // A price that was read counts before one computed from a total that may include the fee.
        const units =
          order &&
          readUnits(
            {
              ...t,
              quantity: order.quantity,
              payout: t.payout ?? (order.quantity ? null : toPay),
            },
            { isContract: true, filled: order.filled },
          );
        if (units && (units.price || t.fee || t.odds === null)) {
          ({ quantity, price } = units);
          if (units.warning) amountWarnings.push(units.warning);
        } else if (t.stake !== null && (toPay !== null || t.odds !== null)) {
          if (toPay !== null && t.odds !== null && !payoutFitsOdds(t.stake, t.odds, toPay))
            amountWarnings.push(
              `The payout of $${toPay.toFixed(2)} does not match $${t.stake.toFixed(2)} at ${t.odds > 0 ? '+' : ''}${t.odds}. Check whether it is the total payout.`,
            );
          try {
            ({ quantity, price } = betToContracts({ stake: t.stake, payout: toPay, odds: t.odds }));
          } catch {
            amountWarnings.push('Check stake and payout: they do not match.');
          }
        }
      }
      const shownLegs = Number(/\b(\d+)[\s-]*(?:picks?|legs?)\b/i.exec(t.exactWording ?? '')?.[1]);
      const missesLegs =
        isParlay && (shownLegs ? shownLegs !== matchedLegs.length : matchedLegs.length < 2);
      if (missesLegs)
        warnings.push(
          `${shownLegs ? `The screenshot says ${shownLegs} legs` : 'This is a parlay'}, but ${matchedLegs.length} could be read. Add a screenshot that shows all of them.`,
        );

      // Build instrument (ordinary Kalshi contract for single non-tie; leg instrument for parlay or whole-number tie).
      let instrument: Instrument | null = null;
      let matchQuality: MatchQuality = 'none';
      let closestNote: string | null = null;
      let livePrice: string | null = null;
      // Always preserve what was read so review cards (whole-number, unmatched, hand-picked) show the real bet!
      let betNote: string | null = isParlay
        ? t.exactWording || `${matchedLegs.length}-leg parlay`
        : matchedLegs[0]?.bet || t.exactWording || null;

      if (
        !isParlay &&
        matchedLegs.length === 1 &&
        matchedLegs[0].ticker &&
        matchedLegs[0].outcome
      ) {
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
          const sideWarn = sideLooksWrong(mOutcome, price, m);
          if (sideWarn) matchWarnings.push(sideWarn);
        }
        if (m.warningNote) {
          matchWarnings.push(m.warningNote);
        } else if (m.ambiguousGame) {
          matchWarnings.push(
            'Multiple open games match this bet (no date shown). Confirm the game and date before posting.',
          );
        } else if (matchQuality === 'check') {
          matchWarnings.push(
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
          matchWarnings.push(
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
            matchWarnings.push(...legNotes);
          } else {
            matchWarnings.push(
              'Multiple open games match one or more legs (no date shown). Confirm the games and dates before posting.',
            );
          }
        } else if (matchedLegs.some((m) => m.matchQuality === 'check')) {
          matchQuality = 'check';
          matchWarnings.push(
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
          const paid = Number(price) / Number(livePrice);
          if (paid > 0 && (paid < 0.8 || paid > 2.5))
            warnings.push(
              'The price does not fit these legs at their current prices. Check that no leg is missing.',
            );
        }
      } else {
        matchQuality = 'none';
        if (!alreadyDecided) missingFields.push('contract');
        const hadKalshiError = matchedLegs.some((m) => m.kalshiError);
        if (!isParlay || matchedLegs.length > 1)
          matchWarnings.push(
            hadKalshiError
              ? 'Could not reach Kalshi right now. Try again in a moment or choose a contract below.'
              : matchedLegs.length > 1
                ? 'One or more parlay legs had no matching Kalshi contract. Choose a contract for each leg.'
                : 'No matching Kalshi contract found. Choose one below or enter by hand.',
          );
      }

      warnings.push(...amountWarnings);

      // Sells and cash-outs must match an open holding the player holds (Findings 7, 9, 10).
      // The slip may still show what the bet would have paid, which is not the cash-out.
      const wouldHavePaid =
        t.stake !== null && t.odds !== null && t.payout !== null
          ? payoutFitsOdds(t.stake, t.odds, t.payout)
          : t.toWin !== null;
      const cashOutDollars = t.cashOut ?? (wouldHavePaid ? null : t.payout);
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
          } else if (!quantity) quantity = heldQty.toFixed();
        } else {
          maxSellQuantity = '0';
          if (isCashOut) {
            alreadyDecided = true;
            warnings.push('This bet is already cashed out and does not match an open position.');
          }
        }
      }

      const stake = isCashOut ? cashOutDollars : t.stake;
      const payout = quantity || (toPay === null ? '' : String(toPay));
      if (isContract) {
        if (!quantity) missingFields.push('quantity');
        if (!price) missingFields.push('price');
      } else {
        if (stake === null) missingFields.push('stake');
        if (!payout) missingFields.push('payout');
      }

      if (isDuplicate(instrument?.id, quantity, action))
        warnings.push('A trade with the same contract and quantity is already on the tape.');

      cards.push({
        id: `card-${idx}`,
        selected: false,
        action,
        kind: 'prediction',
        platform,
        sportsbook: !isContract,
        bet: betNote,
        eventSummary: matchedLegs.length === 1 ? matchedLegs[0].eventSummary : null,
        matchQuality,
        closestNote,
        instrument,
        quantity,
        price,
        fee,
        leverage: '',
        stake: stake === null ? '' : String(stake),
        payout,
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
        matchWarnings,
        missingFields,
        legs: matchedLegs,
        alternatives: matchedLegs.length === 1 && !isParlay ? matchedLegs[0].alternatives : [],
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

    return cards.map((card) => {
      // "Matched" never stands next to a warning.
      const doubtful = card.warnings.length + card.matchWarnings.length > 0;
      const matchQuality =
        doubtful && (card.matchQuality === 'exact' || card.matchQuality === 'closest')
          ? 'check'
          : card.matchQuality;
      return { ...card, matchQuality, selected: isReady({ ...card, matchQuality }) };
    });
  } finally {
    clearTimeout(deadlineTimer);
  }
}
