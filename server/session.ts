import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { hashToken } from './auth.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { HttpError } from './http-error.ts';

export type User = {
  id: string;
  name: string;
  role: string;
  rules_version: string | null;
  email: string | null;
  email_verified: boolean;
};

const secure = config.origin.startsWith('https:');
const userCache = new WeakMap<FastifyRequest, User | null>();

/** The signed-in user, or null. Looked up once per request. */
export async function currentUser(req: FastifyRequest): Promise<User | null> {
  if (userCache.has(req)) return userCache.get(req)!;
  const token = req.cookies[config.cookieName];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const found = await db.query<User>(
    'SELECT u.id,u.name,u.role,u.rules_version,u.email,u.email_verified_at IS NOT NULL AS email_verified FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()',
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

/**
 * Looks the session up again. For a transaction that waited for the user's row: a password reset
 * holding it may have signed everybody out in the meantime.
 */
export async function recheckSession(client: pg.PoolClient, req: FastifyRequest) {
  const { rowCount } = await client.query(
    'SELECT 1 FROM sessions WHERE token_hash=$1 AND expires_at>now()',
    [hashToken(req.cookies[config.cookieName]!)],
  );
  if (!rowCount) throw new HttpError(401, 'Sign in first');
}

export async function requireAdmin(req: FastifyRequest, refusal: string) {
  const user = await currentUser(req);
  if (user?.role !== 'admin') throw new HttpError(403, refusal);
  return user;
}

/**
 * Stores a new session and returns its token; send it with setSessionCookie after committing.
 * Null when the password changed since it was checked: a reset must end this sign-in too.
 */
export async function createSession(
  client: pg.Pool | pg.PoolClient,
  userId: string,
  passwordHash: string,
) {
  const token = randomBytes(32).toString('hex');
  const created = await client.query(
    "INSERT INTO sessions SELECT $1,id,now()+interval '30 days' FROM users WHERE id=$2 AND password_hash=$3 FOR SHARE",
    [hashToken(token), userId, passwordHash],
  );
  return created.rowCount ? token : null;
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
