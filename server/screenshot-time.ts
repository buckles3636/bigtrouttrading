const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAME = `(?:${MONTHS.join('|')})[a-z]*`;

const DATE_WORD = new RegExp(
  `^(?:${MONTH_NAME}|(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*|on|st|nd|rd|th|today|your|local|time)$`,
  'i',
);

const ZONES: Record<string, string> = {
  E: 'America/New_York',
  C: 'America/Chicago',
  M: 'America/Denver',
  P: 'America/Los_Angeles',
};
// Standard-time offsets; the daylight versions (EDT, CDT, ...) are one hour later.
const STANDARD_HOURS: Record<string, number> = { E: -5, C: -6, M: -7, P: -8 };

const CLOCK =
  /(?<![\d:.+-])(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:\s*([ap])\.?\s?m?\b\.?)?|(?<![\d:.+-])(\d{1,2})\s*([ap])\.?m\b\.?/i;
const MONTH_FIRST = new RegExp(
  `\\b(${MONTH_NAME})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`,
  'i',
);
const DAY_FIRST = new RegExp(`\\b(\\d{1,2})\\s+(${MONTH_NAME})\\.?,?\\s+(\\d{4})\\b`, 'i');

const monthNumber = (name: string) =>
  String(MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1).padStart(2, '0');

/** The printed day as YYYY-MM-DD, or null. */
export function readDate(s: string): string | null {
  const iso = /(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(s);
  const us = /(?<!\d)(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})(?!\d)/.exec(s);
  const monthFirst = MONTH_FIRST.exec(s);
  const dayFirst = DAY_FIRST.exec(s);
  const parts = iso
    ? [iso[1], iso[2], iso[3]]
    : us
      ? [us[4].length === 2 ? `20${us[4]}` : us[4], us[1], us[3]]
      : monthFirst
        ? [monthFirst[3], monthNumber(monthFirst[1]), monthFirst[2]]
        : dayFirst
          ? [dayFirst[3], monthNumber(dayFirst[2]), dayFirst[1]]
          : null;
  if (!parts) return null;
  const ymd = parts.map((p) => p.padStart(2, '0')).join('-');
  const t = Date.parse(`${ymd}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(ymd) ? ymd : null;
}

/** 24-hour "HH:MM", or null when AM/PM is missing and would make a difference. */
function readClock(s: string, m: RegExpExecArray): string | null {
  let hour = Number(m[1] ?? m[4]);
  const minute = m[2] ?? '00';
  const half = (m[3] ?? m[5])?.toLowerCase();
  if (hour > 23 || Number(minute) > 59) return null;
  if (half) {
    if (hour > 12 ? half === 'a' : hour === 0 && half === 'p') return null;
    if (hour <= 12) hour = (hour % 12) + (half === 'p' ? 12 : 0);
  } else if (hour >= 1 && hour <= 12 && !/\dT\d{2}:/.test(s)) return null;
  return `${String(hour).padStart(2, '0')}:${minute}`;
}

/** Minutes east of UTC that `timeZone` shows at this instant. */
function zoneOffset(ms: number, timeZone: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  );
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - ms) / 60_000;
}

/**
 * Reads the time printed on a screenshot, never guessing:
 * - With a time zone: the exact instant in `executedAt`.
 * - Without one: `executedLocal` ("2026-01-01T19:05"), which the browser reads in the player's zone.
 * - Incomplete, ambiguous or in the future: both null, so the card marks the time as missing.
 */
export function parseExtractedTime(raw: string | null): {
  executedAt: string | null;
  executedLocal: string | null;
} {
  const missing = { executedAt: null, executedLocal: null };
  const s = raw?.trim() ?? '';
  const clock = CLOCK.exec(s);
  const time = clock && readClock(s, clock);
  const date = readDate(s);
  if (!time || !date) return missing;
  const wall = Date.parse(`${date}T${time}:00Z`);

  const after = s.slice(clock.index + clock[0].length);
  const numeric = /^\s*(?:GMT|UTC)?\s*([+-])(\d{1,2})(?::?(\d{2}))?(?!\d)/.exec(after);
  const named = /\b([ECMP])([SD]?)T\b/.exec(s);
  const spelled = /\b(eastern|central|mountain|pacific)\b/i.exec(s);
  let offset: number;
  if (numeric) {
    const minutes = Number(numeric[2]) * 60 + Number(numeric[3] ?? 0);
    offset = numeric[1] === '-' ? -minutes : minutes;
  } else if (/^\s*Z\b|\b(?:UTC|GMT)\b/.test(after)) {
    offset = 0;
  } else if (named?.[2]) {
    offset = (STANDARD_HOURS[named[1]] + (named[2] === 'D' ? 1 : 0)) * 60;
  } else if (named || spelled) {
    const zone = ZONES[(named ?? spelled)![1][0].toUpperCase()];
    // The second pass settles times within a few hours of a daylight-saving change.
    offset = zoneOffset(wall - zoneOffset(wall, zone) * 60_000, zone);
  } else {
    // A word that is not part of a date may be a time zone this code does not know (AKST, BST).
    const before = s.slice(0, clock.index).match(/\b(?!OCT|SAT)[A-Z]{2,4}T\b/);
    if (before || (after.match(/[a-z]+/gi) ?? []).some((word) => !DATE_WORD.test(word)))
      return missing;
    return { executedAt: null, executedLocal: `${date}T${time}` };
  }
  const ms = wall - offset * 60_000;
  return ms <= Date.now() + 60_000
    ? { executedAt: new Date(ms).toISOString(), executedLocal: null }
    : missing;
}
