import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { hashToken, verifyPassword } from '../auth.ts';
import { config } from '../config.ts';
import { db, transaction } from '../db.ts';
import { HttpError } from '../http-error.ts';
import { cancelLinks, queueEmailCheck, queueResetLink, type Recipient } from '../mail.ts';
import { normalizeName } from '../names.ts';
import { emailSchema, passwordWork } from '../security.ts';
import { recheckSession, requireUser } from '../session.ts';

const forgotten = z.object({ account: z.string().trim().min(1).max(254) });
const emailChange = z.object({
  /** Empty removes the address. */
  email: z.union([z.literal(''), emailSchema]),
  password: z.string().max(128),
});
const token = z.object({ token: z.string().min(32).max(200) });

const FORGOT_ANSWER =
  'If that account has a confirmed email, a reset link is on its way. It works for 30 minutes.';
const MAIL_OFF = 'Mail is not set up here. Ask your competition admin for a reset link.';
const MAIL_DOWN = 'Mail is not working right now. Ask your competition admin for a reset link.';
const LIMIT_REACHED = 'That is enough mail for now. Try again in an hour.';

async function requireMail() {
  if (!config.mailConfigured) throw new HttpError(503, MAIL_OFF);
  const { stopped } = (await db.query('SELECT stopped FROM mail_status')).rows[0];
  if (stopped) throw new HttpError(503, MAIL_DOWN);
}

async function sendResetLink(client: pg.PoolClient, account: string) {
  const byEmail = account.includes('@');
  let key = account;
  if (!byEmail)
    try {
      key = normalizeName(account).key;
    } catch {
      return;
    }
  // Locked, so an address change cannot slip in between and leave a link with the old address.
  const found = await client.query<Recipient>(
    `SELECT id,name,email FROM users WHERE ${byEmail ? 'lower(email)=lower($1)' : 'name_key=$1'} AND email_verified_at IS NOT NULL FOR NO KEY UPDATE`,
    [key],
  );
  if (found.rowCount) await queueResetLink(client, found.rows[0]);
}

export function accountRoutes(app: FastifyInstance) {
  let waiting = 0,
    last: Promise<unknown> = Promise.resolve();
  app.addHook('onClose', () => last);

  // Everything that depends on the account happens after the answer, so neither its text nor its
  // timing tells whether the account exists.
  app.post('/api/forgot-password', async (req) => {
    const { account } = forgotten.parse(req.body);
    await requireMail();
    if (waiting >= 50) throw new HttpError(503, 'The pond is busy. Try again shortly.');
    waiting++;
    last = last
      .then(() => new Promise((done) => setImmediate(done)))
      .then(() => transaction((client) => sendResetLink(client, account)))
      .catch((error) => app.log.error({ code: error.code }, 'Reset mail could not be queued'))
      .finally(() => waiting--);
    return { message: FORGOT_ANSWER };
  });

  app.post('/api/account/email', async (req) => {
    const user = await requireUser(req);
    const { email, password } = emailChange.parse(req.body);
    if (email) await requireMail();
    const { password_hash } = (
      await db.query('SELECT password_hash FROM users WHERE id=$1', [user.id])
    ).rows[0];
    if (!(await passwordWork(() => verifyPassword(password, password_hash))))
      throw new HttpError(400, 'Current password is incorrect');

    return transaction(async (client) => {
      const current = await client.query<{ name: string; email: string | null; verified: boolean }>(
        'SELECT name,email,email_verified_at IS NOT NULL AS verified FROM users WHERE id=$1 AND password_hash=$2 FOR NO KEY UPDATE',
        [user.id, password_hash],
      );
      if (!current.rowCount) throw new HttpError(401, 'Sign in again');
      const { name, email: old, verified } = current.rows[0];
      if (email && verified && old!.toLowerCase() === email.toLowerCase()) return { sent: false };
      await cancelLinks(client, user.id, ['reset', 'check']);
      await client.query('UPDATE users SET email=$1,email_verified_at=NULL WHERE id=$2', [
        email || null,
        user.id,
      ]);
      if (!email) return { sent: false };
      if (!(await queueEmailCheck(client, { id: user.id, name, email })))
        throw new HttpError(429, LIMIT_REACHED);
      return { sent: true };
    });
  });

  app.post('/api/account/email/check', async (req) => {
    const user = await requireUser(req);
    await requireMail();
    return transaction(async (client) => {
      const found = await client.query<Recipient>(
        'SELECT id,name,email FROM users WHERE id=$1 AND email IS NOT NULL AND email_verified_at IS NULL FOR NO KEY UPDATE',
        [user.id],
      );
      await recheckSession(client, req);
      if (!found.rowCount) throw new HttpError(400, 'There is no email address to confirm');
      if (!(await queueEmailCheck(client, found.rows[0]))) throw new HttpError(429, LIMIT_REACHED);
      return { sent: true };
    });
  });

  app.post('/api/verify-email', async (req) => {
    const tokenHash = hashToken(token.parse(req.body).token);
    const expired = () => new HttpError(400, 'This link has expired or was already used');
    const check = (
      await db.query('SELECT user_id,email FROM email_checks WHERE token_hash=$1', [tokenHash])
    ).rows[0];
    if (!check) throw expired();
    try {
      return await transaction(async (client) => {
        await client.query('SELECT 1 FROM users WHERE id=$1 FOR NO KEY UPDATE', [check.user_id]);
        const claimed = await client.query(
          'UPDATE email_checks SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()',
          [tokenHash],
        );
        const confirmed =
          claimed.rowCount &&
          (await client.query(
            'UPDATE users SET email_verified_at=now() WHERE id=$1 AND email=$2 AND email_verified_at IS NULL',
            [check.user_id, check.email],
          ));
        if (!confirmed || !confirmed.rowCount) throw expired();
        return { ok: true };
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        throw new HttpError(409, 'That address is already confirmed for another account');
      throw error;
    }
  });
}
