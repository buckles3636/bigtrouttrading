import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hashToken } from './auth.ts';
import { normalizeName } from './names.ts';

const MIN_PASSWORD_LENGTH = 6;
// Length only: no character classes, blocklist, or joining-password exclusion.
export const passwordSchema = z
  .string()
  .min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters`)
  .max(128);
/** The administrator can change everybody's money. */
export const minPasswordLength = (role: string) => (role === 'admin' ? 12 : MIN_PASSWORD_LENGTH);
export const emailSchema = z.string().trim().max(254).pipe(z.email('Enter a valid email address'));
const consentRoutes = new Set([
  '/api/events',
  '/api/void-trade',
  '/api/marks',
  '/api/admin/entries',
  '/api/screenshot-trades/read',
]);
/** Routes that check a secret or can send mail. */
const PASSWORD_ROUTES = new Set([
  '/api/login',
  '/api/register',
  '/api/reset-password',
  '/api/reset-check',
  '/api/forgot-password',
  '/api/verify-email',
  '/api/account/email',
  '/api/account/email/check',
]);
export function needsConsent(req: { method: string; routeOptions: { url?: string } }) {
  return req.method === 'POST' && consentRoutes.has(req.routeOptions.url || '');
}

export class WindowLimits {
  private entries = new Map<string, { count: number; until: number }>();
  private capacity: number;
  constructor(capacity = 20000) {
    this.capacity = capacity;
  }
  take(key: string, max: number, windowMs = 60000, now = Date.now()) {
    let entry = this.entries.get(key);
    if (!entry || entry.until <= now) {
      if (this.entries.size >= this.capacity) {
        for (const [k, v] of this.entries) if (v.until <= now) this.entries.delete(k);
      }
      // Fail closed under saturation rather than evicting an active login limit.
      if (!entry && this.entries.size >= this.capacity) return false;
      entry = { count: 0, until: now + windowMs };
      this.entries.set(key, entry);
    }
    return ++entry.count <= max;
  }
}
export function browserTokens(secret: string) {
  if (secret.length < 32) throw new Error('RATE_LIMIT_SECRET must contain at least 32 characters');
  const mac = (s: string) => createHmac('sha256', secret).update(s).digest('hex');
  return {
    issue(now = Date.now()) {
      const value = `${randomBytes(24).toString('hex')}.${Math.floor(now / 1000) + 2592000}`;
      return `${value}.${mac(value)}`;
    },
    verify(token: string | undefined, now = Date.now()) {
      if (!token || !/^([a-f0-9]{48})\.([0-9]{10})\.([a-f0-9]{64})$/.test(token)) return null;
      const [id, expiry, signature] = token.split('.');
      if (Number(expiry) <= now / 1000 || Number(expiry) > now / 1000 + 2592060) return null;
      return timingSafeEqual(
        Buffer.from(signature, 'hex'),
        Buffer.from(mac(`${id}.${expiry}`), 'hex'),
      )
        ? id
        : null;
    },
  };
}
export async function installLimits(
  app: FastifyInstance,
  options: {
    secret: string;
    cookieName: string;
    cookiePath: string;
    secure: boolean;
    user: (req: FastifyRequest) => Promise<{ id: string } | null>;
  },
) {
  const tokens = browserTokens(options.secret),
    limits = new WindowLimits();
  let active = 0;
  const admitted = new WeakSet<FastifyRequest>();
  app.addHook('onRequest', async (req, reply) => {
    if (active >= 48)
      return reply
        .code(503)
        .header('Retry-After', '2')
        .send({ error: 'The pond is busy. Try again shortly.' });
    active++;
    admitted.add(req);
    let browser = tokens.verify(req.cookies[options.cookieName]);
    if (!browser) {
      const token = tokens.issue();
      browser = tokens.verify(token)!;
      reply.setCookie(options.cookieName, token, {
        path: options.cookiePath,
        httpOnly: true,
        secure: options.secure,
        sameSite: 'strict',
        maxAge: 2592000,
      });
    }
    const me = await options.user(req);
    const identity = me ? `account:${me.id}` : `browser:${browser}`;
    const path = req.routeOptions.url || 'unknown';
    const max = PASSWORD_ROUTES.has(path)
      ? 10
      : path === '/api/resolve-kalshi' || path === '/api/screenshot-trades/read'
        ? 20
        : 120;
    if (!limits.take(`${path}:${identity}`, max))
      return reply
        .code(429)
        .header('Retry-After', '60')
        .send({ error: 'Too many attempts. Please wait a minute.' });
  });
  const release = (req: FastifyRequest) => {
    if (admitted.delete(req)) active--;
  };
  app.addHook('onResponse', async (req) => release(req));
  app.addHook('onRequestAbort', async (req) => release(req));
  app.addHook('onTimeout', async (req) => release(req));
  app.addHook('preValidation', async (req, reply) => {
    if (req.routeOptions.url === '/api/forgot-password') {
      const account = (req.body as { account?: unknown } | undefined)?.account;
      if (typeof account !== 'string') return;
      if (!limits.take(`forgot:${hashToken(account.trim().toLowerCase())}`, 20))
        return reply
          .code(429)
          .header('Retry-After', '60')
          .send({ error: 'Too many attempts. Please wait a minute.' });
      return;
    }
    if (req.routeOptions.url !== '/api/login') return;
    const body = req.body as { name?: unknown } | undefined;
    if (typeof body?.name !== 'string') return;
    // Account targeting survives cookie resets and multiple browsers. No user names in keys/logs.
    let name: string;
    try {
      name = normalizeName(body.name).key;
    } catch {
      return;
    }
    if (!limits.take(`login-name:${hashToken(name)}`, 20))
      return reply
        .code(429)
        .header('Retry-After', '60')
        .send({ error: 'Too many sign-in attempts for this name. Please wait a minute.' });
  });
}

// Anonymous cookies can be reset under the retained routing. Bound costly work too.
let passwordJobs = 0;
export async function passwordWork<T>(work: () => Promise<T>): Promise<T> {
  if (passwordJobs >= 3)
    throw Object.assign(new Error('Authentication is busy. Try again shortly.'), {
      statusCode: 503,
    });
  passwordJobs++;
  try {
    return await work();
  } finally {
    passwordJobs--;
  }
}
