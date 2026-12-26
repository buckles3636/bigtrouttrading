import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import {
  passwordSchema,
  browserTokens,
  WindowLimits,
  installLimits,
  needsConsent,
  passwordWork,
} from '../server/security.ts';
import { coalescedCache } from '../server/cache.ts';
import { openPriceGroups, parallelLimit, sameQuote } from '../server/pricing.ts';
import type { Event, Instrument } from '../server/ledger.ts';
const secret = 'test-signing-key-'.repeat(4);
test('password policy is length only, including six identical characters and spaces', () => {
  for (const value of ['aaaaaa', '123456', '      ', '💧💧💧💧💧💧'])
    assert.equal(passwordSchema.safeParse(value).success, true);
  for (const value of ['', '12345']) assert.equal(passwordSchema.safeParse(value).success, false);
});
test('browser identifiers cannot be forged, expired or used with another environment key', () => {
  const signer = browserTokens(secret),
    now = Date.now(),
    token = signer.issue(now);
  assert.ok(signer.verify(token, now));
  assert.equal(signer.verify(token + '0', now), null);
  assert.equal(browserTokens(secret + 'dev').verify(token, now), null);
  assert.equal(signer.verify(token, now + 2592000001), null);
});
test('bounded limit store fails closed and expires entries without evicting active account limits', () => {
  const limits = new WindowLimits(2);
  assert.ok(limits.take('a', 1, 100, 0));
  assert.ok(!limits.take('a', 1, 100, 0));
  assert.ok(limits.take('b', 1, 100, 0));
  assert.ok(!limits.take('c', 1, 100, 0));
  assert.ok(limits.take('c', 1, 100, 101));
});
test('different browsers behind the same proxy have independent limits; sessions share account limits', async () => {
  const app = Fastify();
  await app.register(cookie);
  await installLimits(app, {
    secret,
    cookieName: 'browser',
    cookiePath: '/',
    secure: false,
    user: async (req) => (req.cookies.session?.startsWith('account-') ? { id: 'one' } : null),
  });
  app.get('/api/rules', async () => ({ ok: true }));
  app.post('/api/login', async () => ({ ok: true }));
  const first = await app.inject('/api/rules'),
    second = await app.inject('/api/rules');
  const a = first.cookies[0].value,
    b = second.cookies[0].value;
  for (let i = 0; i < 10; i++)
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/login',
          cookies: { browser: a },
          payload: { name: 'A' + i },
        })
      ).statusCode,
      200,
    );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/login',
        cookies: { browser: a },
        payload: { name: 'other' },
      })
    ).statusCode,
    429,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/login',
        cookies: { browser: b },
        payload: { name: 'other' },
      })
    ).statusCode,
    200,
  );
  for (let i = 0; i < 10; i++)
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/login',
          cookies: { browser: a, session: 'account-a' },
          payload: { name: 'C' + i },
        })
      ).statusCode,
      200,
    );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/login',
        cookies: { browser: b, session: 'account-b' },
        payload: { name: 'new' },
      })
    ).statusCode,
    429,
  );
  await app.close();
});
test('login name limit survives browser-cookie resets and forwarded-header spoofing', async () => {
  const app = Fastify();
  await app.register(cookie);
  await installLimits(app, {
    secret,
    cookieName: 'browser',
    cookiePath: '/',
    secure: false,
    user: async () => null,
  });
  app.post('/api/login', async () => ({ ok: true }));
  for (let i = 0; i < 20; i++)
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/login',
          headers: { 'x-forwarded-for': `192.0.2.${i}` },
          payload: { name: '  ODESSA  ' },
        })
      ).statusCode,
      200,
    );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/login', payload: { name: 'Odessa' } }))
      .statusCode,
    429,
  );
  await app.close();
});
test('consent gate protects query strings and encoded route characters', async () => {
  const app = Fastify();
  app.addHook('preHandler', async (req, reply) => {
    if (needsConsent(req)) return reply.code(409).send({ error: 'consent' });
  });
  for (const route of ['/api/events', '/api/void-trade', '/api/marks'])
    app.post(route, async () => ({ unsafe: true }));
  for (const url of [
    '/api/events',
    '/api/events?anything=1',
    '/api/%65vents?x=2',
    '/api/marks?x=1',
    '/api/void-trade?x=1',
  ])
    assert.equal((await app.inject({ method: 'POST', url })).statusCode, 409, url);
  await app.close();
});
test('cache coalesces readers and does not restore stale data after invalidation', async () => {
  let calls = 0,
    release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const cache = coalescedCache(10000, async () => {
    calls++;
    await gate;
    return calls;
  });
  const a = cache.get(),
    b = cache.get();
  assert.equal(calls, 1);
  cache.clear();
  release();
  await Promise.all([a, b]);
  await cache.get();
  assert.equal(calls, 2);
});
test('price groups exclude closed and voided trades without netting different users', () => {
  const instrument: Instrument = {
    id: 'A',
    label: 'A',
    kind: 'stock',
    multiplier: '1',
    currency: 'USD',
    provider: 'alpaca',
    providerId: 'AAPL',
  };
  const trade = (userId: string, id: string, quantity: string, voidedAt?: string): Event => ({
    id: crypto.randomUUID(),
    userId,
    publishedAt: new Date().toISOString(),
    voidedAt,
    data: {
      type: 'trade',
      instrument: { ...instrument, id },
      quantity,
      price: '1',
      fee: '0',
      platform: 'test',
      executedAt: new Date().toISOString(),
      note: '',
    },
  });
  const groups = openPriceGroups(
    [
      trade('a', 'closed', '1'),
      trade('a', 'closed', '-1'),
      trade('a', 'voided', '1', new Date().toISOString()),
      trade('b', 'open', '1'),
      trade('c', 'open2', '-1'),
    ],
    { stake: '100', rebuyBelow: '20' },
  );
  assert.equal(groups.length, 1);
  assert.deepEqual([...groups[0].ids], ['open', 'open2']);
});
test('a settled contract is not priced again', () => {
  const buy = (id: string): Event => ({
    id: crypto.randomUUID(),
    userId: 'a',
    publishedAt: new Date().toISOString(),
    data: {
      type: 'trade',
      instrument: {
        id: `kalshi:${id}:yes`,
        label: id,
        kind: 'prediction',
        multiplier: '1',
        currency: 'USD',
        provider: 'kalshi',
        providerId: id,
        outcome: 'yes',
      },
      quantity: '1',
      price: '0.5',
      fee: '0',
      platform: 'test',
      executedAt: new Date().toISOString(),
      note: '',
    },
  });
  const quote = (source: string) => ({
    price: '1',
    asOf: '2026-10-01T00:00:00Z',
    quality: 'market' as const,
    source,
  });
  const priced = openPriceGroups(
    [buy('SETTLED'), buy('OPEN'), buy('NEW')],
    { stake: '100', rebuyBelow: '20' },
    { 'kalshi:SETTLED:yes': quote('Kalshi settlement'), 'kalshi:OPEN:yes': quote('Kalshi') },
  );
  assert.deepEqual(
    priced.map((g) => g.instrument.providerId),
    ['OPEN', 'NEW'],
  );
});
test('pricing concurrency is bounded and identical source quotes are deduplicated', async () => {
  let active = 0,
    peak = 0,
    done = 0;
  await parallelLimit(
    Array.from({ length: 11 }, (_, i) => i),
    4,
    async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      done++;
    },
  );
  assert.equal(done, 11);
  assert.equal(peak, 4);
  const quote = {
    price: '1',
    asOf: '2026-09-30T00:00:00Z',
    quality: 'market' as const,
    source: 'test',
  };
  assert.ok(sameQuote(quote, { ...quote, asOf: '2026-09-30T00:00:00.000Z' }));
  assert.ok(!sameQuote(quote, { ...quote, price: '2' }));
});
test('expensive password operations have a bounded concurrency budget', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const pending = [passwordWork(() => gate), passwordWork(() => gate), passwordWork(() => gate)];
  await assert.rejects(
    passwordWork(async () => {}),
    /busy/,
  );
  release();
  await Promise.all(pending);
  await passwordWork(async () => {});
});
