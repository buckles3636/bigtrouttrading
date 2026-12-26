import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { equalSecret, hashPassword, hashToken, verifyPassword } from '../auth.ts';
import { config, DEFAULTS } from '../config.ts';
import { db, transaction } from '../db.ts';
import { HttpError } from '../http-error.ts';
import { normalizeName } from '../names.ts';
import { rulesVersion } from '../rules.ts';
import { passwordSchema, passwordWork } from '../security.ts';
import { createSession, endSession, requireUser, setSessionCookie } from '../session.ts';

const acceptedRules = { acceptedRules: z.literal(true), rulesVersion: z.literal(rulesVersion) };
const registration = z.object({
  name: z.string().max(100),
  registrationPassword: z.string().max(200),
  password: passwordSchema,
  confirmPassword: z.string(),
  ...acceptedRules,
  confirmedFunding: z.literal(true),
  /** The amount shown beside that confirmation. Pages that predate it showed the default. */
  confirmedStake: z.string().default(DEFAULTS.stake),
});
const credentials = z.object({ name: z.string().max(100), password: z.string().max(128) });
const passwordReset = z.object({ token: z.string().min(32).max(200), password: passwordSchema });

const BAD_LOGIN = 'Name or personal password is incorrect';
const BAD_RESET = 'Reset code is invalid or expired';

function parseName(input: string) {
  try {
    return normalizeName(input);
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }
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
    let session: string;
    try {
      session = await transaction(async (client) => {
        await client.query(
          'INSERT INTO users(id,name,name_key,password_hash,rules_version,rules_accepted_at) VALUES($1,$2,$3,$4,$5,now())',
          [id, name.name, name.key, passwordHash, rulesVersion],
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
        return createSession(client, id);
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        throw new HttpError(409, 'That name is already registered. Sign in or use your full name.');
      throw error;
    }
    setSessionCookie(reply, session);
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
    const account = (await db.query('SELECT id,password_hash FROM users WHERE name_key=$1', [key]))
      .rows[0];
    const valid = await passwordWork(() =>
      verifyPassword(body.password, account?.password_hash || dummyHash),
    );
    if (!account || !valid) throw new HttpError(401, BAD_LOGIN);

    // A password from before the current policy only earns a short-lived upgrade token.
    if (!passwordSchema.safeParse(body.password).success) {
      const token = randomBytes(32).toString('hex');
      await db.query("INSERT INTO password_resets VALUES($1,$2,now()+interval '15 minutes',NULL)", [
        hashToken(token),
        account.id,
      ]);
      return { passwordUpgradeRequired: true, token };
    }
    setSessionCookie(reply, await createSession(db, account.id));
    return { ok: true };
  });

  app.post('/api/reset-password', async (req) => {
    const body = passwordReset.parse(req.body);
    const tokenHash = hashToken(body.token);
    const usable = await db.query(
      'SELECT 1 FROM password_resets WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()',
      [tokenHash],
    );
    if (!usable.rowCount) throw new HttpError(400, BAD_RESET);

    const passwordHash = await passwordWork(() => hashPassword(body.password));
    return transaction(async (client) => {
      // Claiming the token inside the transaction stops two requests from both using it.
      const claimed = await client.query(
        'UPDATE password_resets SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now() RETURNING user_id',
        [tokenHash],
      );
      if (!claimed.rowCount) throw new HttpError(400, BAD_RESET);
      const userId = claimed.rows[0].user_id;
      await client.query('UPDATE users SET password_hash=$1 WHERE id=$2', [passwordHash, userId]);
      await client.query('DELETE FROM sessions WHERE user_id=$1', [userId]);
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
