import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { hashToken } from './auth.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { HttpError } from './http-error.ts';

export type User = { id: string; name: string; role: string; rules_version: string | null };

const secure = config.origin.startsWith('https:');
const userCache = new WeakMap<FastifyRequest, User | null>();

/** The signed-in user, or null. Looked up once per request. */
export async function currentUser(req: FastifyRequest): Promise<User | null> {
  if (userCache.has(req)) return userCache.get(req)!;
  const token = req.cookies[config.cookieName];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const found = await db.query<User>(
    'SELECT u.id,u.name,u.role,u.rules_version FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()',
    [hashToken(token)],
  );
  const user = found.rows[0] ?? null;
  userCache.set(req, user);
  return user;
}

export async function requireUser(req: FastifyRequest) {
  const user = await currentUser(req);
  if (!user) throw new HttpError(401, 'Sign in first');
  return user;
}

export async function requireAdmin(req: FastifyRequest, refusal: string) {
  const user = await currentUser(req);
  if (user?.role !== 'admin') throw new HttpError(403, refusal);
  return user;
}

/** Stores a new session and returns its token; send it with setSessionCookie after committing. */
export async function createSession(client: pg.Pool | pg.PoolClient, userId: string) {
  const token = randomBytes(32).toString('hex');
  await client.query("INSERT INTO sessions VALUES($1,$2,now()+interval '30 days')", [
    hashToken(token),
    userId,
  ]);
  return token;
}

export function setSessionCookie(reply: FastifyReply, token: string) {
  reply.setCookie(config.cookieName, token, {
    httpOnly: true,
    secure,
    sameSite: 'strict',
    path: config.cookiePath,
    maxAge: 2592000,
  });
}

export async function endSession(req: FastifyRequest, reply: FastifyReply) {
  const token = req.cookies[config.cookieName];
  if (token) await db.query('DELETE FROM sessions WHERE token_hash=$1', [hashToken(token)]);
  reply.clearCookie(config.cookieName, { path: config.cookiePath });
}
