import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { boardCache } from '../board.ts';
import { config } from '../config.ts';
import { db, events, quotes, transaction } from '../db.ts';
import { checkInstrument, checkTrade, insertSnapshot, lockLedger, sameJson } from '../entries.ts';
import { HttpError } from '../http-error.ts';
import { calculate, eventSchema, isPlayer, type Entry } from '../ledger.ts';
import { checkLeverageLimit } from '../leverage-rule.ts';
import { automaticRebuy } from '../rebuy.ts';
import { requireUser } from '../session.ts';

const newEntry = z.object({ requestId: z.string().uuid(), data: eventSchema });
const correction = z.object({ id: z.string().uuid(), reason: z.string().trim().min(3).max(300) });

async function publishEntry(client: pg.PoolClient, userId: string, requestId: string, data: Entry) {
  await lockLedger(client, userId);

  const existing = await client.query(
    'SELECT id,data FROM events WHERE user_id=$1 AND request_id=$2',
    [userId, requestId],
  );
  if (existing.rowCount) {
    if (!(await sameJson(client, existing.rows[0].data, data)))
      throw new HttpError(409, 'Request ID already used for a different entry');
    return existing.rows[0].id as string;
  }
  if (data.type === 'rebuy')
    throw new HttpError(
      400,
      `Rebuys are recorded automatically when total competition value falls below $${config.terms.rebuyBelow}. Do not enter another deposit.`,
    );

  const all = await events(client);
  checkInstrument(all, data);
  const own = all.filter((e) => e.userId === userId);
  if (!isPlayer(own)) throw new HttpError(403, 'This account does not take part');
  const marks = await quotes(client);
  await automaticRebuy(client, userId, own, marks);
  if (data.type === 'trade' && data.instrument.legs?.length) {
    const qty = new Decimal(data.quantity);
    if (qty.lt(0)) {
      const held = new Decimal(
        calculate(own, config.terms, marks).holdings.find(
          (h) => h.instrument.id === data.instrument.id,
        )?.quantity ?? 0,
      );
      if (held.lte(0) || qty.abs().gt(held))
        throw new HttpError(400, 'Cannot sell more of a leg-based position than you hold');
    }
  }
  try {
    checkLeverageLimit(own, data, marks);
    const pending = { id: 'pending', userId, publishedAt: new Date().toISOString(), data };
    calculate([...own, pending], config.terms);
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }

  const id = randomUUID();
  await client.query('INSERT INTO events(id,user_id,request_id,data) VALUES($1,$2,$3,$4)', [
    id,
    userId,
    requestId,
    data,
  ]);
  own.push({ id, userId, publishedAt: new Date().toISOString(), data });
  await insertSnapshot(client, userId, await automaticRebuy(client, userId, own, marks));
  return id;
}

async function voidTrade(client: pg.PoolClient, userId: string, id: string, reason: string) {
  await lockLedger(client, userId);
  const target = (
    await client.query('SELECT * FROM events WHERE id=$1 AND user_id=$2 FOR UPDATE', [id, userId])
  ).rows[0];
  if (!target || target.data.type !== 'trade')
    throw new HttpError(404, 'Trade not found in your account');
  if (target.voided_at) return;
  if (target.created_by)
    throw new HttpError(403, 'The administrator recorded this entry. Ask them to change it.');

  await client.query('UPDATE events SET voided_at=clock_timestamp(),void_reason=$2 WHERE id=$1', [
    id,
    reason,
  ]);
  const own = await events(client, userId);
  let portfolio;
  try {
    portfolio = await automaticRebuy(client, userId, own, await quotes(client));
  } catch {
    throw new HttpError(
      409,
      'This trade affects later cash activity. Ask the administrator to review the correction.',
    );
  }
  await insertSnapshot(client, userId, portfolio);
}

export function tradeRoutes(app: FastifyInstance) {
  app.post('/api/events', async (req) => {
    const user = await requireUser(req);
    const { start, end } = config.schedule;
    if (Date.now() < Date.parse(start) || Date.now() >= Date.parse(end))
      throw new HttpError(403, 'The competition is not open for entries');
    const { requestId, data } = newEntry.parse(req.body);
    if (data.type === 'initial')
      throw new HttpError(403, 'Starting capital is recorded during enrollment');
    const prior = await db.query('SELECT id,data FROM events WHERE user_id=$1 AND request_id=$2', [
      user.id,
      requestId,
    ]);
    if (prior.rowCount) {
      if (!(await sameJson(db, prior.rows[0].data, data)))
        throw new HttpError(409, 'Request ID already used for a different entry');
      return { id: prior.rows[0].id as string };
    }
    if (data.type === 'trade') {
      // Closing an already-held leg-based position (e.g. cashing out after one leg finishes)
      // skips the live "no leg decided" check; publishEntry re-verifies the held amount under the lock.
      let knownInstrument = false;
      if (data.instrument.legs?.length && new Decimal(data.quantity).lt(0)) {
        const own = await events(db, user.id);
        const held = new Decimal(
          calculate(own, config.terms, await quotes(db)).holdings.find(
            (h) => h.instrument.id === data.instrument.id,
          )?.quantity ?? 0,
        );
        if (held.lte(0) || new Decimal(data.quantity).abs().gt(held))
          throw new HttpError(400, 'Cannot sell more of a leg-based position than you hold');
        knownInstrument = true;
      }
      await checkTrade(data, { knownInstrument });
    }

    const id = await transaction((client) => publishEntry(client, user.id, requestId, data));
    boardCache.clear();
    return { id };
  });

  app.post('/api/void-trade', async (req) => {
    const user = await requireUser(req);
    if (Date.now() >= Date.parse(config.schedule.end))
      throw new HttpError(403, 'Trade corrections are closed after the competition deadline');
    const { id, reason } = correction.parse(req.body);
    await transaction((client) => voidTrade(client, user.id, id, reason));
    return { ok: true };
  });
}
