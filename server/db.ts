import pg from 'pg';
import { config } from './config.ts';
export const db = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 8,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
  statement_timeout: 15000,
  idle_in_transaction_session_timeout: 20000,
});
/** Runs work in one transaction on one connection; any thrown error rolls it back. */
export async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
export async function migrate() {
  await db.query(`BEGIN; SELECT pg_advisory_xact_lock(20260928);
CREATE TABLE IF NOT EXISTS users(id uuid PRIMARY KEY,name text NOT NULL,role text NOT NULL DEFAULT 'participant',created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE users ADD COLUMN IF NOT EXISTS name_key text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS rules_version text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS rules_accepted_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS users_name_key ON users(name_key);
CREATE TABLE IF NOT EXISTS rule_versions(version text PRIMARY KEY,content text NOT NULL,recorded_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS rule_acceptances(user_id uuid NOT NULL REFERENCES users(id),version text NOT NULL,accepted_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,version));
INSERT INTO rule_acceptances(user_id,version,accepted_at) SELECT id,rules_version,rules_accepted_at FROM users WHERE rules_version IS NOT NULL AND rules_accepted_at IS NOT NULL ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS snapshots(id bigserial PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),at timestamptz NOT NULL DEFAULT now(),equity numeric,profit numeric,stale boolean NOT NULL DEFAULT false);
CREATE INDEX IF NOT EXISTS snapshots_user_time ON snapshots(user_id,at);
CREATE TABLE IF NOT EXISTS password_resets(token_hash text PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),expires_at timestamptz NOT NULL,used_at timestamptz);
CREATE TABLE IF NOT EXISTS sessions(token_hash text PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS events(id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),request_id uuid NOT NULL,data jsonb NOT NULL,published_at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(user_id,request_id));
ALTER TABLE events ADD COLUMN IF NOT EXISTS voided_at timestamptz;
ALTER TABLE events ADD COLUMN IF NOT EXISTS void_reason text;
CREATE INDEX IF NOT EXISTS events_user_time ON events(user_id,published_at,id);
CREATE INDEX IF NOT EXISTS events_voided ON events(user_id,published_at,voided_at) WHERE voided_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS quotes(id bigserial PRIMARY KEY,instrument_id text NOT NULL,price numeric NOT NULL CHECK(price>=0),as_of timestamptz NOT NULL,source text NOT NULL,quality text NOT NULL,received_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS quotes_latest ON quotes(instrument_id,as_of DESC,id DESC);
CREATE TABLE IF NOT EXISTS manual_marks(id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),instrument_id text NOT NULL,price numeric NOT NULL,as_of timestamptz NOT NULL,evidence text NOT NULL,published_at timestamptz NOT NULL DEFAULT now());
COMMIT;`);
}
export async function events(client: pg.Pool | pg.PoolClient = db) {
  const r = await client.query(
    'SELECT id,user_id AS "userId",published_at AS "publishedAt",voided_at AS "voidedAt",void_reason AS "voidReason",data FROM events ORDER BY published_at,id',
  );
  return r.rows.map((e) => ({ ...e, publishedAt: e.publishedAt.toISOString() }));
}
export async function quotes(client: pg.Pool | pg.PoolClient = db) {
  const r = await client.query(
    `SELECT q.instrument_id,q.price::text,q.as_of,q.source,q.quality,q.received_at FROM (SELECT DISTINCT data->'instrument'->>'id' AS id FROM events WHERE data->>'type'='trade' AND voided_at IS NULL) i CROSS JOIN LATERAL (SELECT * FROM quotes WHERE instrument_id=i.id ORDER BY as_of DESC,id DESC LIMIT 1) q`,
  );
  return Object.fromEntries(
    r.rows.map((q) => [
      q.instrument_id,
      {
        price: q.price,
        asOf: q.as_of.toISOString(),
        source: q.source,
        quality: q.quality,
        receivedAt: q.received_at.toISOString(),
      },
    ]),
  );
}

// First time the worker observed each Kalshi settlement: used as the display date of synthetic "sold" rows.
export async function settlementTimes(client: pg.Pool | pg.PoolClient = db) {
  const r = await client.query(
    `SELECT instrument_id,min(as_of) AS at FROM quotes WHERE source='Kalshi settlement' GROUP BY instrument_id`,
  );
  return Object.fromEntries(r.rows.map((x) => [x.instrument_id, x.at.toISOString()])) as Record<
    string,
    string
  >;
}
