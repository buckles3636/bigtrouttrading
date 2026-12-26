import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { boardCache } from '../board.ts';
import { futuresProduct } from '../coinbase-futures.ts';
import { config } from '../config.ts';
import { quotes, transaction } from '../db.ts';
import { HttpError } from '../http-error.ts';
import { calculate, eventSchema, instrumentKey, type Entry, type Event } from '../ledger.ts';
import { checkLeverageLimit } from '../leverage-rule.ts';
import { automaticRebuy } from '../rebuy.ts';
import { requireUser } from '../session.ts';

type Trade = Extract<Entry, { type: 'trade' }>;

const newEntry = z.object({ requestId: z.string().uuid(), data: eventSchema });
const correction = z.object({ id: z.string().uuid(), reason: z.string().trim().min(3).max(300) });

const EVENT_COLUMNS =
  'SELECT id,user_id AS "userId",published_at AS "publishedAt",voided_at AS "voidedAt",data FROM events';

/** Checks that need no database: competition window, price bounds and futures contract details. */
async function checkTrade(trade: Trade) {
  const { start, end } = config.schedule;
  const executed = Date.parse(trade.executedAt);
  if (executed < Date.parse(start) || executed >= Date.parse(end))
    throw new HttpError(400, 'Execution time must fall within the competition period');
  if (trade.instrument.kind === 'prediction' && Number(trade.price) > 1)
    throw new HttpError(
      400,
      'Prediction contracts cost at most $1. Enter the price in dollars, e.g. 0.54 for 54¢.',
    );
  if (executed > Date.now() + 60000)
    throw new HttpError(400, 'Execution time cannot be in the future');
  if (trade.instrument.kind !== 'perp') return;
  try {
    const product = await futuresProduct(trade.instrument.providerId);
    if (!new Decimal(product.multiplier).eq(trade.instrument.multiplier))
      throw new Error('Contract size does not match Coinbase');
    if (!new Decimal(trade.quantity).isInteger())
      throw new Error('Use whole Coinbase futures contracts');
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }
}

/** True when a retried request carries the same entry, comparing as PostgreSQL stored it. */
async function sameEntry(client: pg.PoolClient, stored: unknown, data: Entry) {
  if (JSON.stringify(stored) === JSON.stringify(JSON.parse(JSON.stringify(data)))) return true;
  const result = await client.query('SELECT $1::jsonb=$2::jsonb AS same', [stored, data]);
  return result.rows[0].same as boolean;
}

/** Serialises ledger writes with each other and with the worker's rebuys. */
const lockLedger = (client: pg.PoolClient) =>
  client.query('SELECT pg_advisory_xact_lock(20260929)');

async function insertSnapshot(
  client: pg.PoolClient,
  userId: string,
  portfolio: ReturnType<typeof calculate>,
) {
  await client.query(
    'INSERT INTO snapshots(user_id,at,equity,profit,stale) VALUES($1,clock_timestamp(),$2,$3,$4)',
    [userId, portfolio.equity, portfolio.profit, portfolio.holdings.some((h) => h.stale)],
  );
}

async function publishEntry(client: pg.PoolClient, userId: string, requestId: string, data: Entry) {
  await lockLedger(client);
  await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [userId]);

  const existing = await client.query(
    'SELECT id,data FROM events WHERE user_id=$1 AND request_id=$2',
    [userId, requestId],
  );
  if (existing.rowCount) {
    if (!(await sameEntry(client, existing.rows[0].data, data)))
      throw new HttpError(409, 'Request ID already used for a different entry');
    return existing.rows[0].id as string;
  }
  if (data.type === 'rebuy')
    throw new HttpError(
      400,
      `Rebuys are recorded automatically when total competition value falls below $${config.terms.rebuyBelow}. Do not enter another deposit.`,
    );

  const all = (await client.query(`${EVENT_COLUMNS} ORDER BY published_at,id`)).rows as Event[];
  if (data.type === 'trade') {
    const conflicts = all.some(
      (e) =>
        e.data.type === 'trade' &&
        e.data.instrument.id === data.instrument.id &&
        instrumentKey(e.data.instrument) !== instrumentKey(data.instrument),
    );
    if (conflicts) throw new HttpError(400, 'Instrument ID already has different contract details');
  }

  const own = all.filter((e) => e.userId === userId);
  const marks = await quotes(client);
  await automaticRebuy(client, userId, own, marks);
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
  await lockLedger(client);
  const target = (
    await client.query('SELECT * FROM events WHERE id=$1 AND user_id=$2 FOR UPDATE', [id, userId])
  ).rows[0];
  if (!target || target.data.type !== 'trade')
    throw new HttpError(404, 'Trade not found in your account');
  if (target.voided_at) return;

  await client.query('UPDATE events SET voided_at=clock_timestamp(),void_reason=$2 WHERE id=$1', [
    id,
    reason,
  ]);
  const own = (
    await client.query(`${EVENT_COLUMNS} WHERE user_id=$1 ORDER BY published_at,id`, [userId])
  ).rows as Event[];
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
    if (data.type === 'trade') await checkTrade(data);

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
