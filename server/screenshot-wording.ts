import {
  isSameStat,
  knownStat,
  normalizeLeague,
  nameWords,
  normText,
  parsePeriod,
  resolveTeams,
  splitGameSides,
  STAT_WORDS,
  textMatchesName,
} from './kalshi-search.ts';
import type { ExtractedLeg, MarketKind } from './screenshot-ai.ts';

const BREAK = /\s*[—–·|•;?\n]\s*|\s+-\s+/;
const NOT_A_PICK =
  /^(?:yes|no|over|under|buy|sell|winner|moneyline|spread|total|full game|\$?\d+(?:\.\d+)?[+¢%]?)(?:\s|$)/i;
const APP_NAME =
  /sportsbook|draft\s?kings|fan\s?duel|kalshi|robinhood|coinbase|betmgm|caesars|espn bet|bet365|fanatics/i;
const LEAGUE_NAME =
  /\b(?:NFL|NBA|WNBA|NHL|MLB|NCAA[A-Z]*|(?:pro|professional|(?:wo)?men's college|college)\s+(?:football|basketball|hockey|baseball))\b/i;
const PERIOD_NAME =
  /\b(?:1st|2nd|3rd|4th|first|second|third|fourth)\s+(?:half|quarter|period)\b|\bfirst\s+5\b(?:\s+innings)?/i;
const ALL_PERIODS = new RegExp(PERIOD_NAME.source, 'gi');
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const PERIOD_CODE = /\b(?:[12]H|[1-4]Q|[1-3]P)\b/;
const ALL_PERIOD_CODES = new RegExp(PERIOD_CODE.source, 'g');
const SEASON_BET =
  /super\s?bowl|champion|world series|stanley cup|\bcup\b|\bmvp\b|division|conference|playoffs?|season|award|title/i;

const WINS_BY =
  /^(.*?)\s+(?:to\s+)?wins?\s+(?:.{0,20}?\s)?by\s+(?:over\s+|more than\s+|(at least)\s+)?(\d+(?:\.\d+)?)\s*(\+|or more)?/i;
const OVER_UNDER =
  /^(.*?)\s*\b(over|under|more than|less than|fewer than|at least)\s+(\d+(?:\.\d+)?)\s*(.*)$/i;
const OR_MORE = /^(.*?)\s*\b(\d+)\s*(?:\+|or more\b)\s*(.*)$/i;
const SIGNED_LINE = /(?:^|[\s(])([+-]\d+(?:\.\d+)?)(?![\d¢%])/;
const WINS = /^(.*?)\s*\b(?:to win|wins?|winner|moneyline)\b\s*(.*)$/i;

/** The words of an ordinary bet on a game. Anything else ("largest lead", "touchdowns") is another bet. */
const GAME_BET_WORDS = new Set(
  `over under more less fewer than at least or total totals points point pts goals goal runs run score
  scores scored combined alternate alt line lines o u ou team full game match in the of by to will
  be and for on at vs win wins winner moneyline money ml spread point handicap puck cover covers
  betting including incl overtime ot beat beats defeat defeats against who week straight single yes no buy bought position contract contracts live
  jan feb mar apr may jun jul aug sep oct nov dec january february march april june july august
  september october november december sun mon tue wed thu fri sat sunday monday tuesday wednesday
  thursday friday saturday today tonight nfl nba wnba nhl mlb ncaa ncaaf ncaab ncaamb ncaawb college
  pro professional football basketball hockey baseball men women
  am pm et ct mt pt est cst mst pst edt cdt mdt pdt`.split(/\s+/),
);

const PLAYER_WORDS = new Set(
  'player players prop props record records have has get gets made milestone milestones jr sr ii iii iv'.split(
    ' ',
  ),
);

/** What was printed about the bet itself, without the periods. */
const printedBet = (leg: ExtractedLeg) =>
  `${leg.exactWording ?? ''} — ${leg.stat ?? ''}`.replace(/−/g, '-').replace(ALL_PERIODS, ' ');

/** Printed words that do not belong to an ordinary bet on this game or player. */
export function unknownWords(leg: ExtractedLeg): string[] {
  const isPlayer = leg.market === 'player_stat';
  const pick = leg.pickedTeamOrPlayer ?? '';
  const teams = isPlayer
    ? leg.teamsOrPlayer.filter((name) => resolveTeams(name, leg.league).length)
    : leg.teamsOrPlayer;
  const names = nameWords([...teams, ...(leg.market === 'total' ? [] : [pick])], leg.league);
  const isKnown = (w: string) =>
    GAME_BET_WORDS.has(w) ||
    names.has(w) ||
    // "K. Durant" may be printed as "Kevin Durant" as well.
    (isPlayer && (PLAYER_WORDS.has(w) || STAT_WORDS.has(w) || names.has(w[0])));
  // A player's team is often only a code: "Kevin Durant (HOU)".
  return normText(printedBet(leg).replace(/\([A-Z]{2,3}\)/g, ' '))
    .split(' ')
    .filter((w) => /[a-z]{2}/.test(w) && !isKnown(w));
}

/** Numbers that are no line: odds, prices, counts, dates, times, records, ranks and team names. */
const OTHER_NUMBERS = new RegExp(
  [
    String.raw`[+-]\d{3,}\b`,
    String.raw`\$\s*[\d,.]+|[\d.]+\s*[¢%]`,
    String.raw`\b\d+\s*(?=@|x\s|contracts?\b)`,
    String.raw`\b${MONTH}\.?\s+\d{1,2}(?:st|nd|rd|th)?\b|\b\d{1,2}\s+${MONTH}\b`,
    String.raw`\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b20\d{2}\b`,
    String.raw`\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*[ap]\.?m\b`,
    String.raw`\(\d+(?:-\d+)*\)|(?:#|\bno\.\s*)\d+|\b(?:week|game)\s+\d+`,
    String.raw`\b\d{2}ers\b|\b(?:[12]H|[1-4]Q|[1-3]P|F5)\b`,
  ].join('|'),
  'gi',
);
const JOINED_NAMES = /\bA\s?&\s?[MT]\b|\bWilliam (?:&|and) Mary\b|\bO\/U\b|\bYes\/No\b/gi;
const JOINER = /[&/]|\+(?!\d)|\band\b|\bor\b(?!\s+(?:more|less|fewer|higher|better)\b)/i;
const STAT = `\\b(?:${[...STAT_WORDS].join('|')})\\b`;
const STATS = new RegExp(`${STAT}(?:(?:\\s*(?:[+&/,]|\\band\\b)+)*\\s*${STAT})*`, 'gi');

/** Words that belong to another kind of bet than this one. */
const OTHER_MARKET: Partial<Record<MarketKind, RegExp>> = {
  winner: /\b(?:over|under|less|fewer|least|totals?|spread|handicap|covers?)\b/i,
  spread: /\b(?:over|under|less|fewer|least|totals?|moneyline|ml)\b/i,
  total: /\b(?:wins?|winner|moneyline|ml|spread|handicap|covers?)\b/i,
};
OTHER_MARKET.team_total = OTHER_MARKET.player_stat = OTHER_MARKET.total;

/**
 * Whether the slip prints more than this one bet explains, such as "Jaguars & Over 30.5" read as the
 * Jaguars to win. Following only one part would be another bet.
 */
export function hasSecondCondition(leg: ExtractedLeg): boolean {
  const { market, stat } = leg;
  let text = printedBet(leg)
    .replace(/\b(?:3|three)[\s-]*pointers?\b|\b3\s?(?:-?pt|pm|s)\b/gi, 'threes')
    .replace(OTHER_NUMBERS, ' ')
    .replace(JOINED_NAMES, ' ')
    .replace(/\bover\s*\/\s*under\b/gi, ' ');
  if (market === 'spread') text = text.replace(/\bby\s+(?:over|more than|at least)\b/gi, 'by');
  if (market && OTHER_MARKET[market]?.test(text)) return true;

  const line = leg.line === null ? null : Math.abs(leg.line);
  const isLine = (n: number) => line !== null && (n === line || (n % 1 === 0 && n === line + 0.5));
  if ((text.match(/\d+(?:\.\d+)?|\.\d+/g) ?? []).some((n) => !isLine(Number(n)))) return true;

  const words = leg.exactWording ?? '';
  const periods = [...words.matchAll(ALL_PERIODS), ...words.matchAll(ALL_PERIOD_CODES)];
  if (new Set(periods.map((m) => parsePeriod(m[0]))).size > 1) return true;

  if (market === 'player_stat') {
    // "Amon-Ra St. Brown" is no stat.
    const name = leg.pickedTeamOrPlayer ?? '';
    if (!JOINER.test(name)) text = text.replaceAll(name, ' ');
    const stats = text.match(STATS) ?? [];
    const isOther = (found: string) =>
      !isSameStat(found, stat) &&
      (JOINER.test(found) ||
        knownStat(found) ||
        found.split(/\s+/).some((word) => knownStat(word) && !isSameStat(word, stat)));
    if (stat ? stats.some(isOther) : new Set(stats).size > 1) return true;
    text = text.replace(STATS, ' ');
  }
  if (JOINER.test(text.replace(/\d\s*\+/g, ' '))) return true;

  // "Over 30.5, Jaguars": a game total names both teams or none.
  if (market !== 'total' || leg.teamsOrPlayer.length !== 2) return false;
  const [a, b] = leg.teamsOrPlayer.map((name) => nameWords([name], leg.league));
  const printed = new Set(normText(words).split(' '));
  const isNamed = (own: Set<string>, other: Set<string>) =>
    [...own].some((w) => w.length > 1 && w !== 'no' && !other.has(w) && printed.has(w));
  return isNamed(a, b) !== isNamed(b, a);
}

/** A period printed only beside the matchup: the one bet on, or how far a live game has come. */
export const headerPeriod = (leg: ExtractedLeg): string | null =>
  leg.period &&
  leg.game?.includes(leg.period) &&
  !`${leg.exactWording ?? ''} ${leg.stat ?? ''}`.includes(leg.period)
    ? leg.period
    : null;

const isPick = (name: string | null): name is string => !!name && !NOT_A_PICK.test(name);

/** Drops what surrounds a name in a contract title: "Will Jacksonville" -> "Jacksonville". */
const subject = (text: string) =>
  text
    .replace(/^.*:\s+(?=\S)/, '')
    .replace(/:\s*$/, '')
    .replace(/^(?:(?:buy|yes|will|the|there be)\b\s*)+/i, '')
    .replace(/\s+(?:to\s+)?(?:scores?|records?|gets?|throws?|have|has)$/i, '')
    .trim();

/** "DAL Mavericks (12-3) @ HOU Rockets · 8 PM" -> the two teams. */
function matchupTeams(text: string | null): string[] | null {
  for (const part of (text ?? '').split(new RegExp(`${BREAK.source}|:\\s+|,\\s+`))) {
    const sides = splitGameSides(part)?.map((side) =>
      side
        .replace(/\((?!OH|FL|UT)[^)]*\)/gi, '')
        .replace(/^(?:#|no\.?\s*)?\d{1,2}\s+|\s+\d{1,3}$/gi, '')
        .trim(),
    );
    if (sides?.every((side) => /^[a-z0-9]/i.test(side) && /[a-z]{2}/i.test(side))) return sides;
  }
  return null;
}

/**
 * Settles what a slip bets on from its printed words, so that matching does not depend on how the
 * reader filled in the other fields. Event contracts ("Jacksonville wins by over 7.5 points?") get
 * the same market, team and line as the sportsbook bet on the same thing.
 */
export function readWording(raw: ExtractedLeg, isContract: boolean): ExtractedLeg {
  const leg = { ...raw };
  const text = (leg.exactWording ?? '').replace(/−/g, '-');
  if (!isPick(leg.pickedTeamOrPlayer)) leg.pickedTeamOrPlayer = null;
  if (leg.league && APP_NAME.test(leg.league)) leg.league = null;
  if (['politics', 'economics', 'crypto_price'].includes(leg.market ?? '')) return leg;

  leg.league ??= LEAGUE_NAME.exec(text)?.[0] ?? null;
  const samePlayer = (name: string) =>
    leg.market === 'player_stat' &&
    normText(name).split(' ').at(-1) ===
      normText(leg.pickedTeamOrPlayer ?? '')
        .split(' ')
        .at(-1);
  const named = leg.teamsOrPlayer.filter((name) => isPick(name) && !samePlayer(name));
  const teams =
    matchupTeams(leg.game) ?? (named.length >= 2 ? named : (matchupTeams(text) ?? named));
  leg.teamsOrPlayer = teams;

  const described = `${text} ${leg.stat ?? ''} ${leg.game ?? ''}`;
  if (!parsePeriod(leg.period) && parsePeriod(leg.period) !== null)
    leg.period = (PERIOD_NAME.exec(described) ?? PERIOD_CODE.exec(described))?.[0] ?? leg.period;
  if (leg.market === 'period')
    leg.market = leg.line === null ? 'winner' : leg.overUnder ? 'total' : 'spread';
  if (leg.market === 'winner' && teams.length < 2 && SEASON_BET.test(described))
    leg.market = 'future';
  if (leg.market === 'future' && (teams.length < 2 || SEASON_BET.test(described))) return leg;

  if (isContract) readContract(leg, text, teams);

  // "25+" and "at least 25" win at 25, so their line is 24.5.
  if (
    leg.line !== null &&
    Number.isInteger(leg.line) &&
    leg.line > 0 &&
    leg.overUnder !== 'under'
  ) {
    const atLeast = /(?<![\d.])(\d+)\s*(?:\+|or more\b)|\bat least\s+(\d+)\b/i.exec(text);
    if (Number(atLeast?.[1] ?? atLeast?.[2]) === leg.line) leg.line -= 0.5;
  }
  if ((leg.market === 'total' || leg.market === 'team_total') && unknownWords(leg).length)
    leg.market = 'other';
  return leg;
}

function readContract(leg: ExtractedLeg, text: string, teams: readonly string[]) {
  const set = (market: MarketKind, fields: Partial<ExtractedLeg> = {}) =>
    Object.assign(leg, { market, ...fields });
  const isTeam = (name: string) =>
    teams.some((t) => textMatchesName(t, name, leg.league)) ||
    resolveTeams(name, leg.league).length > 0;

  const parts = text
    .split(BREAK)
    .map((p) => p.trim())
    .filter(Boolean);
  for (const part of parts) {
    const by = WINS_BY.exec(part);
    if (by && subject(by[1])) {
      const line = Number(by[3]) - (by[2] || by[4] ? 0.5 : 0);
      set('spread', { pickedTeamOrPlayer: subject(by[1]), line, overUnder: null });
      return;
    }
  }

  const isGame = teams.length >= 2 || !!normalizeLeague(leg.league) || teams.some((t) => isTeam(t));
  for (const part of parts) {
    if (/over\s*\/\s*under/i.test(part)) continue;
    const ou = OVER_UNDER.exec(part);
    const more = ou ? null : OR_MORE.exec(part);
    if (!ou && !more) continue;
    const who = subject((ou ?? more)![1]);
    const unit = (ou ? ou[4] : more![3]).replace(/\s*\bscored\b.*$/i, '').trim();
    const isUnder = !!ou && /under|less|fewer/i.test(ou[2]);
    const line = ou ? Number(ou[3]) - (/least/i.test(ou[2]) ? 0.5 : 0) : Number(more![2]) - 0.5;
    const fields = { line, overUnder: isUnder ? ('under' as const) : ('over' as const) };
    const isGeneric =
      !who ||
      !!splitGameSides(who) ||
      !!parsePeriod(who) ||
      /^(?:full game|game|combined|(?:(?:game|combined)\s+)?total(?:\s+(?:points|goals|runs|score))?(?:\s+scored)?|points?|goals?|runs?)$/i.test(
        who,
      );
    const stat = leg.stat ?? unit;
    if (!isGeneric && !isTeam(who)) {
      if (isGame || knownStat(stat))
        set('player_stat', { ...fields, pickedTeamOrPlayer: who, stat });
    } else if (!isGame) {
      // A number about something else, such as "CPI over 3.0%".
    } else if (!isGeneric) {
      set('team_total', { ...fields, pickedTeamOrPlayer: who });
    } else if (/team\s+total/i.test(text)) {
      set(leg.pickedTeamOrPlayer ? 'team_total' : 'other', fields);
    } else if (leg.market === 'player_stat' && leg.pickedTeamOrPlayer) {
      Object.assign(leg, fields);
    } else {
      set('total', { ...fields, pickedTeamOrPlayer: null });
    }
    return;
  }

  if (!isGame) return;
  const signed = SIGNED_LINE.exec(text);
  if (signed && leg.pickedTeamOrPlayer && isTeam(leg.pickedTeamOrPlayer)) {
    set('spread', { line: Number(signed[1]), overUnder: null });
    return;
  }
  if (leg.line !== null || SEASON_BET.test(text)) return;
  for (const part of parts) {
    const wins = WINS.exec(part);
    if (!wins) continue;
    const who = subject(wins[1]);
    if (who && !splitGameSides(who) && isTeam(who)) leg.pickedTeamOrPlayer = who;
    set('winner');
    return;
  }
}
