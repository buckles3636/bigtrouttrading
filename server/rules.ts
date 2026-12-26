import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config, type Config } from './config.ts';

const root = resolve(import.meta.dirname, '..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const SANDBOX_NOTICE =
  '# PUBLIC SANDBOX — SIMULATED MONEY ONLY\n\nThis is a practice environment. No real prize, funding or payment obligations apply. Trading is open now. The competition rules below are shown for rehearsal only.\n\n';

/** Fills {{start}}, {{end}}, {{timezone}}, {{stake}} and {{rebuyBelow}} in a rules file. */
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
    timezone: competition.timezone,
    stake: terms.stake,
    rebuyBelow: terms.rebuyBelow,
  };
  return text.replace(/\{\{(\w+)\}\}/g, (placeholder, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`Unknown rules placeholder ${placeholder}`);
    return values[name];
  });
}

export function buildRules(settings: Config) {
  const competitionRules = renderRules(read(settings.rulesFile), settings);
  const text = settings.sandbox ? SANDBOX_NOTICE + competitionRules : competitionRules;
  return { text, version: sha256(text) };
}

export const { text: rulesText, version: rulesVersion } = buildRules(config);

// Earlier versions that still count as agreement, so a harmless rules edit needs no new consent.
const stillAccepted = new Set([rulesVersion, ...config.acceptedRulesVersions]);
export const hasConsent = (version: string | null | undefined) =>
  !!version && stillAccepted.has(version);

const originalRules = read('docs/RULES-original.md');
export const ruleArchive = [
  { version: rulesVersion, content: rulesText },
  { version: sha256(originalRules), content: originalRules },
];
