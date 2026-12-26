// Sends the queued mails. Runs in the worker, the only process that knows the mail account.
import nodemailer from 'nodemailer';
import type pg from 'pg';
import type { Config } from './config.ts';

/** Seconds to wait after each failed attempt; the mail is dropped when they run out. */
const BACKOFF = [30, 120, 300, 600];
// Mail servers lock an account, or everything behind one address, after too many refused sign-ins.
// Restarting tries again, but not endlessly when something keeps restarting us.
const REFUSALS_BEFORE_COOLDOWN = 5;

export type MailErrorClass =
  | 'sign-in refused'
  | 'no secure connection'
  | 'cannot connect'
  | 'refused by server'
  | 'temporary server problem'
  | 'unknown';

export function classifyMailError(error: unknown): MailErrorClass {
  const {
    code = '',
    originalCode = '',
    responseCode = 0,
  } = error as {
    code?: string;
    originalCode?: string;
    responseCode?: number;
  };
  if (['EAUTH', 'ENOAUTH', 'EOAUTH2'].includes(code) || [530, 534, 535].includes(responseCode))
    return 'sign-in refused';
  if (code === 'ETLS' || /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO/.test(originalCode))
    return 'no secure connection';
  if (responseCode >= 500) return 'refused by server';
  if (responseCode >= 400) return 'temporary server problem';
  if (/^(ECONN|ESOCKET|ETIMEDOUT|EDNS|ENOTFOUND|EAI_AGAIN|EHOST|ENET)/.test(code))
    return 'cannot connect';
  return 'unknown';
}

type Mail = { id: string; recipient: string; subject: string; body: string; attempts: number };

export function createMailer(db: pg.Pool, account: NonNullable<Config['mail']>) {
  const encrypted = new URL(account.url).protocol === 'smtps:';
  const optedOut = new URL(account.url).searchParams.get('ignoreTLS') === 'true';
  const transport = nodemailer.createTransport({
    url: account.url,
    // Never sends the password in the clear unless the operator asks for it in the URL.
    ...(encrypted || optedOut ? {} : { requireTLS: true }),
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  let ready = false,
    waiting = false,
    stopped = false;

  /** One mail at a time; claiming it also schedules the retry, so a crash cannot lose or loop it. */
  async function claim() {
    const found = await db.query<Mail>(
      `UPDATE mail_outbox SET attempts=attempts+1,next_attempt_at=now()+($1::int[])[LEAST(attempts+1,cardinality($1::int[]))]*interval '1 second'
       WHERE id=(SELECT id FROM mail_outbox WHERE next_attempt_at<=now() AND expires_at>now() ORDER BY next_attempt_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING id,recipient,subject,body,attempts`,
      [BACKOFF],
    );
    return found.rows[0];
  }

  async function failed(mail: Mail, error: unknown) {
    const kind = classifyMailError(error);
    const refused = kind === 'sign-in refused';
    if (refused) stopped = true;
    await db.query(
      `UPDATE mail_status SET stopped=stopped OR $2,last_error=$1,last_error_at=now(),
       auth_failures=CASE WHEN NOT $2 THEN auth_failures WHEN auth_failed_at>now()-interval '1 day' THEN auth_failures+1 ELSE 1 END,
       auth_failed_at=CASE WHEN $2 THEN now() ELSE auth_failed_at END`,
      [kind, refused],
    );
    if (refused) {
      console.error('Mail stopped: the server refused the sign-in. Fix SMTP_URL, then restart.');
      return;
    }
    // The error itself can quote the address, so only its class is logged.
    console.error('Mail not sent:', kind);
    if (kind === 'refused by server' || mail.attempts > BACKOFF.length)
      await db.query('DELETE FROM mail_outbox WHERE id=$1', [mail.id]);
  }

  /** Forgets an earlier refusal. When refusals pile up across restarts, waits out an hour first. */
  async function start() {
    const status = await db.query<{ stopped: boolean }>(
      `UPDATE mail_status SET stopped=auth_failures>=$1 AND auth_failed_at>now()-interval '1 hour' RETURNING stopped`,
      [REFUSALS_BEFORE_COOLDOWN],
    );
    const cooling = status.rows[0].stopped;
    if (cooling && !waiting)
      console.error('Mail waits for an hour: the server refused repeated sign-ins.');
    waiting = cooling;
    ready = !cooling;
  }

  return {
    /** Sends everything that is due. */
    async run() {
      if (!ready) await start();
      await db.query('DELETE FROM mail_outbox WHERE expires_at<=now()');
      while (ready && !stopped) {
        const mail = await claim();
        if (!mail) return;
        try {
          await transport.sendMail({
            from: account.from,
            // An address object is used as is, without parsing it for names or comments.
            to: { name: '', address: mail.recipient },
            envelope: { from: account.from.address, to: [mail.recipient] },
            subject: mail.subject,
            text: mail.body,
            headers: { 'Auto-Submitted': 'auto-generated' },
          });
        } catch (error) {
          await failed(mail, error);
          // An unreachable server would fail the rest too; they stay due for the next round.
          if (['cannot connect', 'no secure connection'].includes(classifyMailError(error))) return;
          continue;
        }
        await db.query('DELETE FROM mail_outbox WHERE id=$1', [mail.id]);
        await db.query('UPDATE mail_status SET last_success_at=now(),auth_failures=0');
      }
    },
  };
}
