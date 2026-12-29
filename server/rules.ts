import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config, DEFAULTS, type Config } from './config.ts';

const root = resolve(import.meta.dirname, '..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const SANDBOX_NOTICE =
  '# PUBLIC SANDBOX — SIMULATED MONEY ONLY\n\nThis is a practice environment. No real prize, funding or payment obligations apply. Trading is open now. The competition rules below are shown for rehearsal only.\n\n';

/** Fills {{start}}, {{end}}, {{resultsUntil}}, {{timezone}}, {{stake}} and {{rebuyBelow}} in a rules file. */
export function renderRules(text: string, { competition, terms }: Config) {
  const date = (value: string) =>
    new Date(value).toLocaleString('en-US', {
      timeZone: competition.timezone,
      month: 'long',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });
  const values: Record<string, string> = {
    start: date(competition.start),
    end: date(competition.end),
    resultsUntil: date(competition.resultsUntil),
    timezone: competition.timezone,
    stake: terms.stake,
    rebuyBelow: terms.rebuyBelow,
  };
  return text.replace(/\{\{(\w+)\}\}/g, (placeholder, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`Unknown rules placeholder ${placeholder}`);
    return values[name];
  });
}

/**
 * The bundled rules state the default amounts and dates in words. Refuse to enforce different ones
 * under that text: players would agree to terms that do not apply.
 */
export function checkBundledRules(source: string, { competition, terms, rulesFile }: Config) {
  if (resolve(root, rulesFile) !== resolve(root, DEFAULTS.rulesFile)) return;
  const has = (...names: string[]) => names.some((name) => source.includes(`{{${name}}}`));
  const sameTime = (a: string, b: string) => Date.parse(a) === Date.parse(b);
  const uncovered = [
    terms.stake !== DEFAULTS.stake && !has('stake') && 'STAKE',
    terms.rebuyBelow !== DEFAULTS.rebuyBelow && !has('rebuyBelow') && 'REBUY_BELOW',
    !sameTime(competition.start, DEFAULTS.start) && !has('start') && 'COMPETITION_START',
    !sameTime(competition.end, DEFAULTS.end) && !has('end') && 'COMPETITION_END',
    !sameTime(competition.resultsUntil, competition.end) &&
      !has('resultsUntil') &&
      'COMPETITION_RESULTS_UNTIL',
    competition.timezone !== DEFAULTS.timezone && !has('start', 'end', 'timezone') && 'TIMEZONE',
  ].filter(Boolean);
  if (uncovered.length)
    throw new Error(
      `${DEFAULTS.rulesFile} does not reflect ${uncovered.join(', ')}. Set RULES_FILE to rules that match, or use placeholders such as {{stake}}.`,
    );
}

export function buildRules(settings: Config) {
  const source = read(settings.rulesFile);
  checkBundledRules(source, settings);
  const competitionRules = renderRules(source, settings);
  const text = settings.sandbox ? SANDBOX_NOTICE + competitionRules : competitionRules;
  return { text, version: sha256(text) };
}

export const { text: rulesText, version: rulesVersion } = buildRules(config);

// Earlier versions that still count as agreement, so a harmless rules edit needs no new consent.
const stillAccepted = new Set([rulesVersion, ...config.acceptedRulesVersions]);
export const hasConsent = (version: string | null | undefined) =>
  !!version && stillAccepted.has(version);

export const ruleArchive = [{ version: rulesVersion, content: rulesText }];
