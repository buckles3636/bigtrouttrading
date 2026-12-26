import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { hashToken } from './auth.ts';
import { config } from './config.ts';

export type Recipient = { id: string; name: string; email: string };
type Kind = 'reset' | 'check' | 'notice';

export const MAILS_PER_ACCOUNT = 3;
export const MAILS_PER_HOUR = 100;
export const RESET_MINUTES = 30;
const CHECK_HOURS = 24;

const sign = '\n\nBig Trout Trading\n';
export const mails = {
  reset: (name: string, link: string) => ({
    subject: 'Reset your Big Trout password',
    body: `Hi ${name},\n\nHere is your link to choose a new password:\n\n${link}\n\nIt works once, for the next ${RESET_MINUTES} minutes. If you didn't ask for it, ignore this mail and your password stays the same.${sign}`,
  }),
  check: (name: string, link: string) => ({
    subject: 'Confirm your email for Big Trout',
    body: `Hi ${name},\n\nOpen this link to confirm that this address belongs to your Big Trout account:\n\n${link}\n\nIt works for ${CHECK_HOURS} hours. We only use your address to help you get back in if you forget your password. If you don't have an account, ignore this mail.${sign}`,
  }),
  notice: (name: string) => ({
    subject: 'Your Big Trout password was changed',
    body: `Hi ${name},\n\nYour password was just changed and every device was signed out. If that was you, you're all set.\n\nIf it wasn't, reset your password right away at ${config.siteUrl} and tell your competition admin.${sign}`,
  }),
};

/** Serialises the hourly counts. Take it after any lock on the user row, never before. */
const lockMail = (client: pg.PoolClient) => client.query('SELECT pg_advisory_xact_lock(20260930)');

async function hasRoom(client: pg.PoolClient, userId: string) {
  await lockMail(client);
  const { own, total } = (
    await client.query(
      "SELECT count(*) FILTER(WHERE user_id=$1)::int AS own,count(*)::int AS total FROM mail_log WHERE at>now()-interval '1 hour'",
      [userId],
    )
  ).rows[0];
  return own < MAILS_PER_ACCOUNT && total < MAILS_PER_HOUR;
}

async function queue(
  client: pg.PoolClient,
  to: Recipient,
  kind: Kind,
  mail: { subject: string; body: string },
  lifetimeMinutes: number,
  sendAt: Date | null = null,
) {
  await client.query('INSERT INTO mail_log(user_id,at) VALUES($1,COALESCE($2,now()))', [
    to.id,
    sendAt,
  ]);
  await client.query(
    `INSERT INTO mail_outbox(id,user_id,kind,recipient,subject,body,expires_at,next_attempt_at)
     VALUES($1,$2,$3,$4,$5,$6,COALESCE($8,now())+$7*interval '1 minute',COALESCE($8,now()))`,
    [randomUUID(), to.id, kind, to.email, mail.subject, mail.body, lifetimeMinutes, sendAt],
  );
}

/** Mails a single-use reset link. False when an hourly limit is reached. */
export async function queueResetLink(client: pg.PoolClient, to: Recipient) {
  if (!(await hasRoom(client, to.id))) return false;
  const token = randomBytes(32).toString('hex');
  await client.query(
    "INSERT INTO password_resets VALUES($1,$2,now()+$3*interval '1 minute',NULL)",
    [hashToken(token), to.id, RESET_MINUTES],
  );
  const link = `${config.siteUrl}#reset/${token}`;
  await queue(client, to, 'reset', mails.reset(to.name, link), RESET_MINUTES);
  return true;
}

/** Mails a link that proves the address is theirs. False when an hourly limit is reached. */
export async function queueEmailCheck(client: pg.PoolClient, to: Recipient) {
  if (!(await hasRoom(client, to.id))) return false;
  const token = randomBytes(32).toString('hex');
  await client.query(
    "INSERT INTO email_checks(token_hash,user_id,email,expires_at) VALUES($1,$2,$3,now()+$4*interval '1 hour')",
    [hashToken(token), to.id, to.email, CHECK_HOURS],
  );
  const link = `${config.siteUrl}#verify/${token}`;
  await queue(client, to, 'check', mails.check(to.name, link), CHECK_HOURS * 60);
  return true;
}

/** Never refused: at either limit it waits for the hour to free a place. */
export async function queuePasswordNotice(client: pg.PoolClient, to: Recipient) {
  await lockMail(client);
  const blocking = await client.query<{ until: Date | null }>(
    `WITH recent AS (SELECT user_id,at FROM mail_log WHERE at>now()-interval '1 hour')
     SELECT GREATEST((SELECT at FROM recent WHERE user_id=$1 ORDER BY at DESC OFFSET $2 LIMIT 1),
      (SELECT at FROM recent ORDER BY at DESC OFFSET $3 LIMIT 1))+interval '1 hour' AS until`,
    [to.id, MAILS_PER_ACCOUNT - 1, MAILS_PER_HOUR - 1],
  );
  await queue(client, to, 'notice', mails.notice(to.name), 24 * 60, blocking.rows[0].until);
}

/** Kills links already mailed or waiting, after a password or address change. */
export async function cancelLinks(client: pg.PoolClient, userId: string, kinds: Kind[]) {
  if (kinds.includes('reset'))
    await client.query(
      'UPDATE password_resets SET used_at=now() WHERE user_id=$1 AND used_at IS NULL',
      [userId],
    );
  if (kinds.includes('check'))
    await client.query(
      'UPDATE email_checks SET used_at=now() WHERE user_id=$1 AND used_at IS NULL',
      [userId],
    );
  await client.query('DELETE FROM mail_outbox WHERE user_id=$1 AND kind=ANY($2)', [userId, kinds]);
}
