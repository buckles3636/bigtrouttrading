import { readFileSync } from 'node:fs';
import Decimal from 'decimal.js';
import { z } from 'zod';
import type { CompetitionSettings } from '../shared/competition.ts';

// Compose passes unset variables through as empty strings.
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema);
const text = (fallback: string) => optional(z.string().default(fallback));
const list = optional(
  z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
);
const instant = (fallback: string) =>
  optional(z.string().datetime({ offset: true }).default(fallback));
const dollars = (fallback: string) =>
  optional(
    z
      .string()
      .regex(/^\d{1,12}(\.\d{1,2})?$/, 'Use a dollar amount such as 100')
      .default(fallback)
      .transform((value) => new Decimal(value).toString()),
  );
const isTimezone = (value: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

// Messages must not repeat the value: an SMTP URL holds a password.
const isSmtpUrl = (value: string) =>
  URL.canParse(value) &&
  ['smtp:', 'smtps:'].includes(new URL(value).protocol) &&
  !!new URL(value).hostname;
/** Splits `Big Trout <mail@example.com>` or a bare address. */
function mailbox(value: string, context: z.RefinementCtx) {
  const [, name, bracketed] = /^([^<>\r\n]*)<([^<>]+)>$/.exec(value.trim()) ?? [];
  const address = z.email().safeParse(bracketed ?? value.trim());
  if (address.success)
    return { name: name?.trim().replace(/^"(.*)"$/, '$1') || 'Big Trout', address: address.data };
  context.addIssue({ code: 'custom', message: 'Use Name <address> or an address' });
  return z.NEVER;
}

/** The competition the bundled rules file describes. */
export const DEFAULTS = {
  start: '2026-09-29T17:00:00Z',
  end: '2026-12-29T18:00:00Z',
  timezone: 'America/Chicago',
  stake: '100',
  rebuyBelow: '20',
  rulesFile: 'docs/RULES.md',
};

const schema = z.object({
  APP_ENV: text('production'),
  DATABASE_URL: optional(z.string().optional()),
  PORT: optional(z.coerce.number().int().min(0).max(65535).default(8100)),
  APP_ORIGIN: text('http://localhost:8100'),
  APP_ALLOWED_ORIGINS: list,
  RATE_LIMIT_SECRET: text(''),
  REGISTRATION_PASSWORD: optional(z.string().optional()),
  ALPACA_CONFIGURED: text('false'),
  ALPACA_KEY: text(''),
  ALPACA_SECRET: text(''),
  ALPACA_STOCK_FEED: optional(z.enum(['iex', 'sip']).default('iex')),
  ALPACA_OPTION_FEED: optional(z.enum(['indicative', 'opra']).default('indicative')),
  // Test override for local Kalshi fixtures; production uses the public Kalshi API.
  KALSHI_API_URL: optional(
    z
      .string()
      .url()
      .refine((v) => ['https:', 'http:'].includes(new URL(v).protocol), 'Use an http(s) URL')
      .default('https://external-api.kalshi.com/trade-api/v2'),
  ),
  // Optional extra series search endpoint; empty disables it (feature works without it).
  KALSHI_SEARCH_URL: optional(
    z
      .string()
      .refine(
        (v) =>
          v === 'off' || (URL.canParse(v) && ['https:', 'http:'].includes(new URL(v).protocol)),
        'Use an http(s) URL or off',
      )
      .default('https://api.elections.kalshi.com/v1/search/series'),
  ),
  OPENAI_API_KEY: text(''),
  OPENAI_API_KEY_FILE: text(''),
  // Test override for local OpenAI fixtures; production uses the OpenAI Responses API.
  OPENAI_API_URL: optional(
    z
      .string()
      .url()
      .refine((v) => ['https:', 'http:'].includes(new URL(v).protocol), 'Use an http(s) URL')
      .default('https://api.openai.com/v1/responses'),
  ),
  MAIL_CONFIGURED: text('false'),
  SMTP_URL: optional(
    z
      .string()
      .refine(isSmtpUrl, 'Use smtps://user:password@host:465, with special characters encoded')
      .optional(),
  ),
  MAIL_FROM: optional(z.string().transform(mailbox).optional()),
  COMPETITION_START: instant(DEFAULTS.start),
  COMPETITION_END: instant(DEFAULTS.end),
  COMPETITION_RESULTS_UNTIL: optional(z.string().datetime({ offset: true }).optional()),
  TIMEZONE: optional(z.string().default(DEFAULTS.timezone).refine(isTimezone, 'Unknown time zone')),
  STAKE: dollars(DEFAULTS.stake),
  REBUY_BELOW: dollars(DEFAULTS.rebuyBelow),
  RULES_FILE: text(DEFAULTS.rulesFile),
  ACCEPTED_RULES_VERSIONS: list,
});

export function loadConfig(source: NodeJS.ProcessEnv) {
  const env = schema.parse(source);
  const sandbox = env.APP_ENV === 'sandbox';
  if (sandbox && new URL(env.DATABASE_URL || '').pathname !== '/bigtrout_dev')
    throw new Error('Sandbox must use its isolated bigtrout_dev database');
  if (Date.parse(env.COMPETITION_START) >= Date.parse(env.COMPETITION_END))
    throw new Error('COMPETITION_START must be before COMPETITION_END');
  const resultsUntil = env.COMPETITION_RESULTS_UNTIL ?? env.COMPETITION_END;
  if (Date.parse(resultsUntil) < Date.parse(env.COMPETITION_END))
    throw new Error('COMPETITION_RESULTS_UNTIL must not be before COMPETITION_END');
  if (!new Decimal(env.REBUY_BELOW).lt(env.STAKE))
    throw new Error('REBUY_BELOW must be less than STAKE');

  let openaiKey = env.OPENAI_API_KEY.trim();
  if (!openaiKey && env.OPENAI_API_KEY_FILE) {
    try {
      openaiKey = readFileSync(env.OPENAI_API_KEY_FILE, 'utf8').trim();
    } catch {
      throw new Error('Could not read OPENAI_API_KEY_FILE');
    }
  }

  const competition: CompetitionSettings = {
    start: env.COMPETITION_START,
    end: env.COMPETITION_END,
    resultsUntil,
    timezone: env.TIMEZONE,
  };
  return {
    sandbox,
    cookieName: sandbox ? 'trout_sandbox_session' : 'trout_session',
    browserCookieName: sandbox ? 'trout_sandbox_browser' : 'trout_browser',
    cookiePath: sandbox ? '/dev' : '/',
    databaseUrl: env.DATABASE_URL,
    port: env.PORT,
    origin: env.APP_ORIGIN,
    allowedOrigins: env.APP_ALLOWED_ORIGINS,
    rateLimitSecret: env.RATE_LIMIT_SECRET,
    registrationPassword: env.REGISTRATION_PASSWORD,
    alpaca: {
      // Only the worker holds the key; the web server is just told that there is one.
      configured: env.ALPACA_CONFIGURED === 'true' || !!(env.ALPACA_KEY && env.ALPACA_SECRET),
      key: env.ALPACA_KEY,
      secret: env.ALPACA_SECRET,
      stockFeed: env.ALPACA_STOCK_FEED,
      optionFeed: env.ALPACA_OPTION_FEED,
    },
    kalshiApiUrl: env.KALSHI_API_URL.replace(/\/+$/, ''),
    kalshiSearchUrl: env.KALSHI_SEARCH_URL === 'off' ? '' : env.KALSHI_SEARCH_URL,
    openai: {
      configured: !!openaiKey,
      key: openaiKey,
      apiUrl: env.OPENAI_API_URL,
      model: 'gpt-5.4-mini-2026-03-17',
    },
    /** Address of the site itself, ending in a slash. */
    siteUrl: new URL(sandbox ? '/dev/' : '/', env.APP_ORIGIN).href,
    // Only the worker holds the mail account; the web server is just told that there is one.
    mailConfigured: env.MAIL_CONFIGURED === 'true',
    mail: env.SMTP_URL && env.MAIL_FROM ? { url: env.SMTP_URL, from: env.MAIL_FROM } : null,
    competition,
    // The sandbox is always open for trading; the rules still describe the real competition.
    schedule: sandbox
      ? {
          timezone: env.TIMEZONE,
          start: '2000-01-01T00:00:00Z',
          end: '2100-01-01T00:00:00Z',
          resultsUntil: '2100-01-01T00:00:00Z',
        }
      : competition,
    terms: { stake: env.STAKE, rebuyBelow: env.REBUY_BELOW },
    rulesFile: env.RULES_FILE,
    acceptedRulesVersions: env.ACCEPTED_RULES_VERSIONS,
  };
}
export type Config = ReturnType<typeof loadConfig>;
export const config = loadConfig(process.env);
