import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { config } from '../config.ts';
import { db, events, quotes, transaction } from '../db.ts';
import { HttpError } from '../http-error.ts';
import { calculate } from '../ledger.ts';
import { hasConsent } from '../rules.ts';
import { extractTradesFromImages } from '../screenshot-ai.ts';
import { validateScreenshotImages } from '../screenshot-images.ts';
import { buildReviewCards } from '../screenshot-matcher.ts';
import { currentUser, requireUser } from '../session.ts';

export const SCREENSHOT_USER_DAILY_LIMIT = 20;
export const SCREENSHOT_GLOBAL_DAILY_LIMIT = 100;
const MAX_CONCURRENT_READS = 2;
/** From a complete upload to the answer: AI reading, its one retry and the Kalshi search. */
const READ_MS = 45_000;
const OTHER_BODY_MS = 15_000;
// 12 MB decoded images = 16 MB base64; allow 18 MB total for JSON/data-URL framing.
const READ_BODY_LIMIT = 18 * 1024 * 1024;
const QUOTA_LOCK_ID = 20260930;

export async function getScreenshotQuota(userId: string, pool: pg.Pool = db) {
  const { rows } = await pool.query<{ own: number; total: number }>(
    `SELECT
       COALESCE(SUM(attempts) FILTER (WHERE user_id=$1), 0)::int AS own,
       COALESCE(SUM(attempts), 0)::int AS total
     FROM screenshot_usage
     WHERE day=(now() AT TIME ZONE 'UTC')::date`,
    [userId],
  );
  const { own, total } = rows[0] ?? { own: 0, total: 0 };
  const remaining = Math.max(
    0,
    Math.min(SCREENSHOT_USER_DAILY_LIMIT - own, SCREENSHOT_GLOBAL_DAILY_LIMIT - total),
  );
  return { used: own, dailyLimit: SCREENSHOT_USER_DAILY_LIMIT, remaining };
}

/** Durable atomic daily quota check & increment, run BEFORE the paid OpenAI call. */
export async function reserveScreenshotAttempt(userId: string, pool: pg.Pool = db) {
  return transaction(
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [QUOTA_LOCK_ID]);
      const { rows } = await client.query<{ own: number; total: number }>(
        `SELECT
           COALESCE(SUM(attempts) FILTER (WHERE user_id=$1), 0)::int AS own,
           COALESCE(SUM(attempts), 0)::int AS total
         FROM screenshot_usage
         WHERE day=(now() AT TIME ZONE 'UTC')::date`,
        [userId],
      );
      const { own, total } = rows[0] ?? { own: 0, total: 0 };
      if (own >= SCREENSHOT_USER_DAILY_LIMIT || total >= SCREENSHOT_GLOBAL_DAILY_LIMIT)
        throw new HttpError(429, 'Daily screenshot read limit reached. Try again tomorrow (UTC).');
      await client.query(
        `INSERT INTO screenshot_usage(day, user_id, attempts)
         VALUES((now() AT TIME ZONE 'UTC')::date, $1, 1)
         ON CONFLICT(day, user_id) DO UPDATE SET attempts = screenshot_usage.attempts + 1`,
        [userId],
      );
      const remaining = Math.max(
        0,
        Math.min(
          SCREENSHOT_USER_DAILY_LIMIT - (own + 1),
          SCREENSHOT_GLOBAL_DAILY_LIMIT - (total + 1),
        ),
      );
      return { used: own + 1, dailyLimit: SCREENSHOT_USER_DAILY_LIMIT, remaining };
    },
    { pool },
  );
}

export function screenshotRoutes(app: FastifyInstance, allowedOrigins: ReadonlySet<string>) {
  let activeReads = 0;
  const admitted = new WeakSet<FastifyRequest>();
  const inHandler = new WeakSet<FastifyRequest>();
  const release = (req: FastifyRequest) => {
    if (admitted.delete(req)) activeReads--;
  };
  // Release immediately if upload aborts or body parsing fails before the route handler runs.
  // Once the handler starts, its own try/finally owns the slot until all work ends.
  app.addHook('onRequestAbort', async (req) => {
    if (!inHandler.has(req)) release(req);
  });
  app.addHook('onResponse', async (req) => {
    if (!inHandler.has(req)) release(req);
  });
  app.addHook('onError', async (req) => {
    if (!inHandler.has(req)) release(req);
  });

  // Only an admitted upload gets the server's full request time.
  app.addHook('onRequest', async (req) => {
    if (req.raw.complete || req.method === 'GET') return;
    const timer = setTimeout(() => {
      if (!req.raw.complete && !admitted.has(req)) req.raw.destroy();
    }, OTHER_BODY_MS);
    req.raw.once('close', () => clearTimeout(timer));
  });

  app.get('/api/screenshot-trades/status', async (req) => {
    const user = await requireUser(req);
    if (!user.player)
      return { enabled: false, dailyLimit: SCREENSHOT_USER_DAILY_LIMIT, used: 0, remaining: 0 };
    if (!config.openai.configured)
      return { enabled: false, dailyLimit: SCREENSHOT_USER_DAILY_LIMIT, used: 0, remaining: 0 };
    const quota = await getScreenshotQuota(user.id);
    return { enabled: true, ...quota };
  });

  app.post(
    '/api/screenshot-trades/read',
    {
      bodyLimit: READ_BODY_LIMIT,
      // Refuse signed-out, non-player, wrong-origin, closed-competition, unconsented, or busy requests
      // BEFORE Fastify reads any bytes of the large upload body.
      onRequest: async (req, reply) => {
        if (!allowedOrigins.has(req.headers.origin || ''))
          return reply.code(403).send({ error: 'Request origin not allowed' });
        if (!config.openai.configured)
          return reply.code(503).send({ error: 'Screenshot reading is not enabled' });
        const user = await currentUser(req);
        if (!user) return reply.code(401).send({ error: 'Sign in required' });
        if (!user.player) return reply.code(403).send({ error: 'This account does not take part' });
        if (!hasConsent(user.rules_version))
          return reply
            .code(409)
            .send({ error: 'Read and accept the updated rules before continuing' });
        const { start, end } = config.schedule;
        if (Date.now() < Date.parse(start) || Date.now() >= Date.parse(end))
          return reply.code(403).send({ error: 'The competition is not open for entries' });
        const ct = String(req.headers['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (ct !== 'application/json')
          return reply.code(415).send({ error: 'Expected JSON screenshot upload' });
        const len = Number(req.headers['content-length'] || 0);
        if (len > READ_BODY_LIMIT)
          return reply.code(413).send({ error: 'Screenshot upload is too large' });
        if (activeReads >= MAX_CONCURRENT_READS)
          return reply
            .code(429)
            .header('Retry-After', '5')
            .send({ error: 'Other screenshots are being read. Try again in a moment.' });
        // If the socket closed during await currentUser(req), never take a slot (onRequestAbort already fired).
        if (req.raw.destroyed || req.raw.aborted || req.socket?.destroyed || reply.raw.destroyed)
          return;
        activeReads++;
        admitted.add(req);
        const onPreHandlerClose = () => {
          if (!inHandler.has(req)) release(req);
        };
        reply.raw.once('close', onPreHandlerClose);
        req.raw.once('aborted', onPreHandlerClose);
        if (req.raw.destroyed || req.raw.aborted || req.socket?.destroyed || reply.raw.destroyed) {
          release(req);
          return;
        }
      },
    },
    async (req, reply) => {
      inHandler.add(req);
      const ac = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) ac.abort();
      };
      reply.raw.once('close', onClose);
      // Nothing is sent while reading, so the idle limit that guards the upload must wait.
      req.raw.setTimeout(READ_MS + 10_000);
      const deadlineMs = Date.now() + READ_MS;
      try {
        const user = await requireUser(req);
        const body = req.body as { images?: unknown } | undefined;
        const images = validateScreenshotImages(body?.images);
        const quota = await reserveScreenshotAttempt(user.id);

        const extracted = await extractTradesFromImages(images, {
          signal: ac.signal,
          timeoutMs: deadlineMs - Date.now(),
        });
        const [ownEvents, marks] = await Promise.all([events(db, user.id), quotes(db)]);
        const portfolio = calculate(ownEvents, config.terms, marks);
        const trades = await buildReviewCards(
          extracted.trades,
          {
            ownEvents,
            holdings: portfolio.holdings,
            alpacaConfigured: config.alpaca.configured,
          },
          {
            signal: ac.signal,
            openai: { signal: ac.signal },
            deadlineMs,
          },
        );

        return {
          trades,
          warnings: extracted.warnings,
          quota,
          holdings: portfolio.holdings
            .filter((h) => Number(h.quantity) > 0)
            .map((h) => ({
              id: h.instrument.id,
              providerId: h.instrument.providerId,
              outcome: h.instrument.outcome ?? null,
              quantity: h.quantity,
            })),
        };
      } finally {
        reply.raw.off('close', onClose);
        release(req);
      }
    },
  );
}
