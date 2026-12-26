// Wording for the competition window, derived from the server's settings.
import { inCompetitionTime } from './format';
import { settings } from './settings';

const DAY = 86400000;
const MONTH_WORDS = [
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
];

/** "Central Time" (long) or "CT" (short). */
function zoneName(width: 'long' | 'short') {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: settings.competition.timezone,
    timeZoneName: `${width}Generic`,
  }).formatToParts(new Date(settings.competition.end));
  return parts.find((part) => part.type === 'timeZoneName')!.value;
}
const region = () => zoneName('long').replace(/ Time$/, '');

/** "12:00 PM", with a plain space in place of the narrow one some browsers insert. */
const clock = () =>
  inCompetitionTime(settings.competition.end, { hour: 'numeric', minute: '2-digit' }).replace(
    /\u202f/g,
    ' ',
  );
const clockOrNoon = () => (clock() === '12:00 PM' ? 'noon' : clock());
const capitalise = (text: string) => text[0].toUpperCase() + text.slice(1);
const monthDay = (time: string) => inCompetitionTime(time, { month: 'long', day: 'numeric' });
const year = (time: string) => inCompetitionTime(time, { year: 'numeric' });

function dateRange(separator: string) {
  const { start, end } = settings.competition;
  const startYear = year(start) === year(end) ? '' : `, ${year(start)}`;
  return `${monthDay(start)}${startYear}${separator}${monthDay(end)}, ${year(end)}`;
}

export const rulesWindow = () =>
  `Competition time: ${zoneName('long')} · ${dateRange('–')}, ${clockOrNoon()}.`;
export const signInWindow = () => `${dateRange(' – ')} · ${capitalise(clockOrNoon())} ${region()}`;
export const closingTicker = () => {
  const date = inCompetitionTime(settings.competition.end, { month: 'short', day: 'numeric' });
  return `CLOSES ${date} · ${clockOrNoon()} ${zoneName('short')}`.toUpperCase();
};
/** "Tuesday, December 29, 2026 at 12:00 PM Central" */
export const closingMoment = () => {
  const date = inCompetitionTime(settings.competition.end, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
  return `${date} at ${clock()} ${region()}`;
};
export const startYear = () => year(settings.competition.start);

/** The length of the competition, as a count and a unit. */
export function duration() {
  const days = Math.round(
    (Date.parse(settings.competition.end) - Date.parse(settings.competition.start)) / DAY,
  );
  if (days < 45) return { count: days, word: String(days), unit: days === 1 ? 'day' : 'days' };
  const months = Math.round(days / 30.44);
  return { count: months, word: MONTH_WORDS[months - 1] ?? String(months), unit: 'months' };
}
