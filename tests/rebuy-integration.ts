// Disposable database only. Run with DATABASE_URL targeting /rebuy_test.
import assert from 'node:assert/strict';
import pg from 'pg';
import { automaticRebuy } from '../server/rebuy.ts';
import { calculate as ledger, type Event } from '../server/ledger.ts';
const terms = { stake: '100', rebuyBelow: '20' };
const calculate = (events: Event[], quotes?: Parameters<typeof ledger>[2], now?: number) =>
  ledger(events, terms, quotes, now);
if (new URL(process.env.DATABASE_URL || '').pathname !== '/rebuy_test')
  throw Error('Disposable rebuy_test database required');
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const userId = crypto.randomUUID(),
  now = Date.parse('2026-11-13T06:00:00Z');
await db.query(`CREATE TABLE events(id uuid PRIMARY KEY,user_id uuid NOT NULL,request_id uuid NOT NULL,data jsonb NOT NULL,published_at timestamptz NOT NULL DEFAULT clock_timestamp(),voided_at timestamptz,UNIQUE(user_id,request_id));
 CREATE ROLE rebuy_worker;GRANT SELECT,INSERT ON events TO rebuy_worker;`);
const add = async (data: any) =>
  db.query('INSERT INTO events(id,user_id,request_id,data) VALUES($1,$2,$3,$4)', [
    crypto.randomUUID(),
    userId,
    crypto.randomUUID(),
    data,
  ]);
await add({ type: 'initial', amount: '100', note: '' });
await add({ type: 'fee', amount: '85', note: '' });
async function attempt(rollback = false) {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE rebuy_worker');
    await c.query('SELECT pg_advisory_xact_lock(20260929)');
    const events = (
      await c.query(
        'SELECT id,user_id AS "userId",published_at AS "publishedAt",voided_at AS "voidedAt",data FROM events WHERE user_id=$1 ORDER BY published_at,id',
        [userId],
      )
    ).rows as Event[];
    const p = await automaticRebuy(c, userId, events, {}, now);
    assert.equal(p.prizeValue, '100');
    assert.equal(p.profit, '-85');
    await c.query(rollback ? 'ROLLBACK' : 'COMMIT');
    return p;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
await attempt(true);
assert.equal(
  (await db.query("SELECT count(*) FROM events WHERE data->>'type'='rebuy'")).rows[0].count,
  '0',
);
await Promise.all([attempt(), attempt(), attempt()]);
await attempt();
assert.equal(
  (await db.query("SELECT count(*) FROM events WHERE data->>'type'='rebuy'")).rows[0].count,
  '1',
);
const all = (
  await db.query(
    'SELECT id,user_id AS "userId",published_at AS "publishedAt",data FROM events ORDER BY published_at,id',
  )
).rows;
assert.equal(calculate(all).rebuyTotal, '85');
console.log(
  'PASS: actual PostgreSQL rollback, concurrent worker/API attempts and retries create exactly one durable rebuy using insert-only role.',
);
await db.end();
