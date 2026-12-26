import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { equalSecret, hashPassword, hashToken, verifyPassword } from '../auth.ts';
import { config, DEFAULTS } from '../config.ts';
import { db, transaction } from '../db.ts';
import { HttpError } from '../http-error.ts';
import { cancelLinks, queueEmailCheck, queuePasswordNotice } from '../mail.ts';
import { normalizeName } from '../names.ts';
import { rulesVersion } from '../rules.ts';
import { emailSchema, minPasswordLength, passwordSchema, passwordWork } from '../security.ts';
import { createSession, endSession, requireUser, setSessionCookie } from '../session.ts';

const acceptedRules = { acceptedRules: z.literal(true), rulesVersion: z.literal(rulesVersion) };
const registration = z.object({
  name: z.string().max(100),
  registrationPassword: z.string().max(200),
  password: passwordSchema,
  confirmPassword: z.string(),
  email: z.union([z.literal(''), emailSchema]).default(''),
  ...acceptedRules,
  confirmedFunding: z.literal(true),
  /** The amount shown beside that confirmation. Pages that predate it showed the default. */
  confirmedStake: z.string().default(DEFAULTS.stake),
});
const credentials = z.object({ name: z.string().max(100), password: z.string().max(128) });
const passwordReset = z.object({ token: z.string().min(32).max(200), password: passwordSchema });

const BAD_LOGIN = 'Name or personal password is incorrect';
const BAD_RESET = 'This reset link has expired or was already used. Ask for a new one.';

function parseName(input: string) {
  try {
    return normalizeName(input);
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }
}

async function openReset(tokenHash: string) {
  const { rows } = await db.query<{ id: string; name: string; role: string }>(
    'SELECT u.id,u.name,u.role FROM password_resets r JOIN users u ON u.id=r.user_id WHERE r.token_hash=$1 AND r.used_at IS NULL AND r.expires_at>now()',
    [tokenHash],
  );
  if (!rows.length) throw new HttpError(400, BAD_RESET);
  const [{ id, name, role }] = rows;
  return { id, name, minLength: minPasswordLength(role) };
}

export async function authRoutes(app: FastifyInstance) {
  // Verified against when the name is unknown, so both failures take the same time.
  const dummyHash = await hashPassword(randomBytes(32).toString('hex'));

  app.post('/api/register', async (req, reply) => {
    const body = registration.parse(req.body);
    const secret = config.registrationPassword;
    if (!secret) throw new HttpError(503, 'Registration is not configured yet');
    if (!equalSecret(body.registrationPassword, secret))
      throw new HttpError(401, 'Incorrect new-user password');
    if (body.password !== body.confirmPassword)
      throw new HttpError(400, 'Personal passwords must match');
    const { stake } = config.terms;
    if (body.confirmedStake !== stake)
      throw new HttpError(400, `The starting stake is $${stake}. Reload the page and confirm it.`);
    const name = parseName(body.name);
    if (Date.now() >= Date.parse(config.schedule.end))
      throw new HttpError(403, 'Competition registration has closed');

    const passwordHash = await passwordWork(() => hashPassword(body.password));
    const id = randomUUID();
    const initial = {
      type: 'initial',
      amount: stake,
      note: config.sandbox
        ? `Simulated $${stake} sandbox starting balance`
        : `Participant confirmed $${stake} of personal competition capital at registration`,
    };
    let session: Awaited<ReturnType<typeof createSession>>;
    try {
      session = await transaction(async (client) => {
        await client.query(
          'INSERT INTO users(id,name,name_key,password_hash,rules_version,rules_accepted_at,email) VALUES($1,$2,$3,$4,$5,now(),$6)',
          [id, name.name, name.key, passwordHash, rulesVersion, body.email || null],
        );
        await client.query('INSERT INTO rule_acceptances(user_id,version) VALUES($1,$2)', [
          id,
          rulesVersion,
        ]);
        await client.query('INSERT INTO events(id,user_id,request_id,data) VALUES($1,$2,$3,$4)', [
          randomUUID(),
          id,
          randomUUID(),
          initial,
        ]);
        await client.query('INSERT INTO snapshots(user_id,equity,profit) VALUES($1,$2,0)', [
          id,
          stake,
        ]);
        if (body.email && config.mailConfigured)
          await queueEmailCheck(client, { id, name: name.name, email: body.email });
        return createSession(client, id, passwordHash);
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        throw new HttpError(409, 'That name is already registered. Sign in or use your full name.');
      throw error;
    }
    setSessionCookie(reply, session!);
    return { ok: true };
  });

  app.post('/api/login', async (req, reply) => {
    const body = credentials.parse(req.body);
    let key: string;
    try {
      key = normalizeName(body.name).key;
    } catch {
      throw new HttpError(401, BAD_LOGIN);
    }
    const account = (
      await db.query('SELECT id,role,password_hash FROM users WHERE name_key=$1', [key])
    ).rows[0];
    const valid = await passwordWork(() =>
      verifyPassword(body.password, account?.password_hash || dummyHash),
    );
    if (!account || !valid) throw new HttpError(401, BAD_LOGIN);

    const superseded = () => new HttpError(401, BAD_LOGIN);
    // A password from before the current policy only earns a short-lived upgrade token.
    if (body.password.length < minPasswordLength(account.role)) {
      const token = randomBytes(32).toString('hex');
      const created = await db.query(
        "INSERT INTO password_resets SELECT $1,id,now()+interval '15 minutes',NULL FROM users WHERE id=$2 AND password_hash=$3 FOR SHARE",
        [hashToken(token), account.id, account.password_hash],
      );
      if (!created.rowCount) throw superseded();
      return { passwordUpgradeRequired: true, token };
    }
    const session = await createSession(db, account.id, account.password_hash);
    if (!session) throw superseded();
    setSessionCookie(reply, session);
    return { ok: true };
  });

  /** Whose password a reset link changes, so the page can say so before anything is typed. */
  app.post('/api/reset-check', async (req) => {
    const { token } = z.object({ token: z.string().min(32).max(200) }).parse(req.body);
    const { name, minLength } = await openReset(hashToken(token));
    return { name, minLength };
  });

  app.post('/api/reset-password', async (req) => {
    const body = passwordReset.parse(req.body);
    const tokenHash = hashToken(body.token);
    const { id: userId, minLength } = await openReset(tokenHash);
    if (body.password.length < minLength)
      throw new HttpError(400, `Use at least ${minLength} characters`);

    const passwordHash = await passwordWork(() => hashPassword(body.password));
    return transaction(async (client) => {
      const user = (
        await client.query(
          'SELECT id,name,CASE WHEN email_verified_at IS NOT NULL THEN email END AS email FROM users WHERE id=$1 FOR NO KEY UPDATE',
          [userId],
        )
      ).rows[0];
      // Claiming the token inside the transaction stops two requests from both using it.
      const claimed = await client.query(
        'UPDATE password_resets SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()',
        [tokenHash],
      );
      if (!claimed.rowCount) throw new HttpError(400, BAD_RESET);
      await client.query('UPDATE users SET password_hash=$1 WHERE id=$2', [passwordHash, userId]);
      await client.query('DELETE FROM sessions WHERE user_id=$1', [userId]);
      // An unconfirmed address could belong to whoever caused the reset.
      await cancelLinks(client, userId, ['reset', 'check']);
      if (user.email && config.mailConfigured) await queuePasswordNotice(client, user);
      return { ok: true };
    });
  });

  app.post('/api/logout', async (req, reply) => {
    await endSession(req, reply);
    return { ok: true };
  });

  app.post('/api/accept-rules', async (req) => {
    const user = await requireUser(req);
    z.object(acceptedRules).parse(req.body);
    return transaction(async (client) => {
      await client.query(
        'INSERT INTO rule_acceptances(user_id,version) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [user.id, rulesVersion],
      );
      await client.query('UPDATE users SET rules_version=$1,rules_accepted_at=now() WHERE id=$2', [
        rulesVersion,
        user.id,
      ]);
      return { ok: true };
    });
  });
}
