import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import Fastify, { type FastifyError } from 'fastify';
import { z } from 'zod';
import { boardCache } from './board.ts';
import { config } from './config.ts';
import { HttpError } from './http-error.ts';
import { accountRoutes } from './routes/account.ts';
import { adminRoutes } from './routes/admin.ts';
import { authRoutes } from './routes/auth.ts';
import { boardRoutes } from './routes/board.ts';
import { marketRoutes } from './routes/market.ts';
import { screenshotRoutes } from './routes/screenshot.ts';
import { siteRoutes } from './routes/site.ts';
import { tradeRoutes } from './routes/trades.ts';
import { hasConsent } from './rules.ts';
import { installLimits, needsConsent } from './security.ts';
import { currentUser } from './session.ts';

/** Successful writes to these routes change what the board shows. */
const BOARD_WRITES = [
  '/api/register',
  '/api/events',
  '/api/void-trade',
  '/api/marks',
  '/api/admin/entries',
];
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

export async function buildApp() {
  const app = Fastify({
    // Database errors quote the offending row, which can hold an address.
    logger: { redact: ['err.detail', 'err.where'] },
    bodyLimit: 32768,
    // A whole upload may take a minute on a slow phone; screenshot.ts keeps other bodies to 15 s.
    requestTimeout: 60000,
    http: { headersTimeout: 15000, connectionsCheckingInterval: 5000 },
    connectionTimeout: 15000,
    maxRequestsPerSocket: 1000,
    // The sandbox site lives under /dev/, with or without a proxy that strips the prefix.
    rewriteUrl: (req) => (config.sandbox ? req.url!.replace(/^\/dev(\/|(?=\?)|$)/, '/') : req.url!),
  });
  const allowedOrigins = new Set([config.origin, ...config.allowedOrigins]);

  await app.register(cookie);
  await installLimits(app, {
    secret: config.rateLimitSecret,
    cookieName: config.browserCookieName,
    cookiePath: config.cookiePath,
    secure: config.origin.startsWith('https:'),
    user: currentUser,
  });

  app.addHook('onSend', async (req, reply) => {
    if (
      req.method === 'POST' &&
      reply.statusCode < 300 &&
      BOARD_WRITES.includes(req.routeOptions.url || '')
    )
      boardCache.clear();
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  });

  app.addHook('preHandler', async (req, reply) => {
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if (!isRead && !allowedOrigins.has(req.headers.origin || ''))
      return reply.code(403).send({ error: 'Request origin not allowed' });
    if (needsConsent(req)) {
      const user = await currentUser(req);
      if (user?.player && !hasConsent(user.rules_version))
        return reply
          .code(409)
          .send({ error: 'Read and accept the updated rules before continuing' });
    }
  });

  app.setErrorHandler((error: FastifyError, _req, reply) => {
    if (error instanceof z.ZodError)
      return reply.code(400).send({ error: error.issues.map((issue) => issue.message).join('; ') });
    if (error instanceof HttpError)
      return reply.code(error.statusCode).send({ error: error.message });
    const status = error.statusCode;
    if (status === 429)
      return reply.code(429).send({ error: 'Too many attempts. Please wait a minute.' });
    app.log.error(error);
    const code = status && status >= 400 && status < 500 ? status : status === 503 ? 503 : 500;
    reply.code(code).send({
      error:
        status === 503 ? 'The pond is busy. Try again shortly.' : 'Request could not be completed',
    });
  });

  siteRoutes(app);
  marketRoutes(app);
  await authRoutes(app);
  accountRoutes(app);
  boardRoutes(app);
  tradeRoutes(app);
  screenshotRoutes(app, allowedOrigins);
  await adminRoutes(app);

  const site = resolve(config.sandbox ? 'dist-dev' : 'dist');
  if (existsSync(site)) await app.register(staticFiles, { root: site });
  return app;
}
