import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { hashToken } from './auth.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { HttpError } from './http-error.ts';

const DAY = 86400;
const SESSION_SECONDS = 30 * DAY;
const ADMIN_SESSION_SECONDS = DAY / 2;

export type User = {
  id: string;
  name: string;
  role: string;
  rules_version: string | null;
  email: string | null;
  email_verified: boolean;
  /** False for an admin account that only runs the competition. */
  player: boolean;
};

const secure = config.origin.startsWith('https:');
const userCache = new WeakMap<FastifyRequest, User | null>();

/** The signed-in user, or null. Looked up once per request. */
export async function currentUser(req: FastifyRequest): Promise<User | null> {
  if (userCache.has(req)) return userCache.get(req)!;
  const token = req.cookies[config.cookieName];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const found = await db.query<User>(
    `SELECT u.id,u.name,u.role,u.rules_version,u.email,u.email_verified_at IS NOT NULL AS email_verified,
     EXISTS(SELECT 1 FROM events e WHERE e.user_id=u.id AND e.data->>'type'='initial') AS player
     FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()
     AND (u.role<>'admin' OR s.created_at>now()-$2::int*interval '1 second')`,
    [hashToken(token), ADMIN_SESSION_SECONDS],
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

export async function requireAdmin(req: FastifyRequest) {
  const user = await currentUser(req);
  if (user?.role !== 'admin') throw new HttpError(403, 'Only the administrator can do this');
  return user;
}

/**
 * Stores a new session and returns its token and lifetime; send them with setSessionCookie after committing.
 * Null when the password changed since it was checked: a reset must end this sign-in too.
 */
export async function createSession(
  client: pg.Pool | pg.PoolClient,
  userId: string,
  passwordHash: string,
) {
  const token = randomBytes(32).toString('hex');
  const created = await client.query<{ seconds: number }>(
    `INSERT INTO sessions(token_hash,user_id,expires_at)
     SELECT $1,id,now()+(CASE WHEN role='admin' THEN $4::int ELSE $5::int END)*interval '1 second' FROM users WHERE id=$2 AND password_hash=$3 FOR SHARE
     RETURNING extract(epoch FROM expires_at-now())::int AS seconds`,
    [hashToken(token), userId, passwordHash, ADMIN_SESSION_SECONDS, SESSION_SECONDS],
  );
  return created.rowCount ? { token, seconds: created.rows[0].seconds } : null;
}

export function setSessionCookie(
  reply: FastifyReply,
  { token, seconds }: { token: string; seconds: number },
) {
  reply.setCookie(config.cookieName, token, {
    httpOnly: true,
    secure,
    sameSite: 'strict',
    path: config.cookiePath,
    maxAge: seconds,
  });
}

export async function endSession(req: FastifyRequest, reply: FastifyReply) {
  const token = req.cookies[config.cookieName];
  if (token) await db.query('DELETE FROM sessions WHERE token_hash=$1', [hashToken(token)]);
  reply.clearCookie(config.cookieName, { path: config.cookiePath });
}
