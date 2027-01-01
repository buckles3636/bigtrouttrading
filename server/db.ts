import pg from 'pg';
import { config } from './config.ts';
import type { Event } from './ledger.ts';
export const db = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 8,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
  statement_timeout: 15000,
  idle_in_transaction_session_timeout: 20000,
});
/** Runs work in one transaction on one connection; any thrown error, or `discard`, rolls it back. */
export async function transaction<T>(
  work: (client: pg.PoolClient) => Promise<T>,
  { discard = false, pool = db } = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query(discard ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
const concurrentIndexes = [
  [
    'snapshots_user_time',
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS snapshots_user_time ON snapshots(user_id,at)',
  ],
  [
    'quotes_latest',
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS quotes_latest ON quotes(instrument_id,as_of DESC,id DESC)',
  ],
  [
    'quotes_settled',
    "CREATE INDEX CONCURRENTLY IF NOT EXISTS quotes_settled ON quotes(instrument_id,as_of) WHERE source='Kalshi settlement'",
  ],
  [
    'quotes_received',
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS quotes_received ON quotes(instrument_id,received_at)',
  ],
] as const;

export async function migrate(pool: pg.Pool = db) {
  const client = await pool.connect();
  let locked = false;
  let inTx = false;
  let broken = false;
  try {
    // Migrations can build large indexes; clear the pool's request timeout for this connection.
    await client.query('SET statement_timeout = 0');
    // Poll instead of blocking in pg_advisory_lock: a blocked statement holds a snapshot that
    // deadlocks against another migrator's CREATE INDEX CONCURRENTLY.
    while (
      !(await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(20260928) AS ok')).rows[0]
        .ok
    )
      await new Promise((done) => setTimeout(done, 100));
    locked = true;
    await client.query('BEGIN');
    inTx = true;
    await client.query(`CREATE TABLE IF NOT EXISTS users(id uuid PRIMARY KEY,name text NOT NULL,role text NOT NULL DEFAULT 'participant',created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE users ADD COLUMN IF NOT EXISTS name_key text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS rules_version text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS rules_accepted_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS users_name_key ON users(name_key);
CREATE TABLE IF NOT EXISTS rule_versions(version text PRIMARY KEY,content text NOT NULL,recorded_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS rule_acceptances(user_id uuid NOT NULL REFERENCES users(id),version text NOT NULL,accepted_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,version));
INSERT INTO rule_acceptances(user_id,version,accepted_at) SELECT id,rules_version,rules_accepted_at FROM users WHERE rules_version IS NOT NULL AND rules_accepted_at IS NOT NULL ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS snapshots(id bigserial PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),at timestamptz NOT NULL DEFAULT now(),equity numeric,profit numeric,stale boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS password_resets(token_hash text PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),expires_at timestamptz NOT NULL,used_at timestamptz);
CREATE TABLE IF NOT EXISTS sessions(token_hash text PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS events(id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),request_id uuid NOT NULL,data jsonb NOT NULL,published_at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(user_id,request_id));
ALTER TABLE events ADD COLUMN IF NOT EXISTS voided_at timestamptz;
ALTER TABLE events ADD COLUMN IF NOT EXISTS void_reason text;
CREATE INDEX IF NOT EXISTS events_user_time ON events(user_id,published_at,id);
CREATE INDEX IF NOT EXISTS events_voided ON events(user_id,published_at,voided_at) WHERE voided_at IS NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS users_verified_email ON users(lower(email)) WHERE email_verified_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS email_checks(token_hash text PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),email text NOT NULL,expires_at timestamptz NOT NULL,used_at timestamptz);
CREATE TABLE IF NOT EXISTS mail_outbox(id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),kind text NOT NULL,recipient text NOT NULL,subject text NOT NULL,body text NOT NULL,expires_at timestamptz NOT NULL,next_attempt_at timestamptz NOT NULL DEFAULT now(),attempts int NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS mail_log(id bigserial PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS mail_log_at ON mail_log(at);
CREATE TABLE IF NOT EXISTS mail_status(id boolean PRIMARY KEY DEFAULT true CHECK(id),stopped boolean NOT NULL DEFAULT false,last_success_at timestamptz,last_error text,last_error_at timestamptz,auth_failures int NOT NULL DEFAULT 0,auth_failed_at timestamptz);
INSERT INTO mail_status DEFAULT VALUES ON CONFLICT DO NOTHING;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE events ADD COLUMN IF NOT EXISTS recorded_at timestamptz;
ALTER TABLE events ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES users(id);
ALTER TABLE events ADD COLUMN IF NOT EXISTS created_reason text;
ALTER TABLE events ADD COLUMN IF NOT EXISTS voided_by uuid REFERENCES users(id);
ALTER TABLE events ADD COLUMN IF NOT EXISTS replaces uuid REFERENCES events(id);
CREATE UNIQUE INDEX IF NOT EXISTS events_replaces ON events(replaces) WHERE replaces IS NOT NULL;
CREATE TABLE IF NOT EXISTS admin_actions(id bigserial PRIMARY KEY,request_id uuid NOT NULL UNIQUE,admin_id uuid NOT NULL REFERENCES users(id),at timestamptz NOT NULL DEFAULT clock_timestamp(),action text NOT NULL,user_id uuid REFERENCES users(id),event_id uuid REFERENCES events(id),replacement_id uuid REFERENCES events(id),reason text,request jsonb NOT NULL,details jsonb NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS snapshot_rebuilds(id bigserial PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),since timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS quotes(id bigserial PRIMARY KEY,instrument_id text NOT NULL,price numeric NOT NULL CHECK(price>=0),as_of timestamptz NOT NULL,source text NOT NULL,quality text NOT NULL,received_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS manual_marks(id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),instrument_id text NOT NULL,price numeric NOT NULL,as_of timestamptz NOT NULL,evidence text NOT NULL,published_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS screenshot_usage(day date NOT NULL,user_id uuid NOT NULL REFERENCES users(id),attempts int NOT NULL DEFAULT 0,PRIMARY KEY(day,user_id));`);
    await client.query('COMMIT');
    inTx = false;
    // Rebuild any index left invalid by an interrupted concurrent build.
    const invalid = await client.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_index i ON i.indexrelid=c.oid
       JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname=current_schema() AND c.relname=ANY($1) AND NOT i.indisvalid`,
      [concurrentIndexes.map(([name]) => name)],
    );
    for (const { name } of invalid.rows)
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${client.escapeIdentifier(name)}`);
    for (const [, sql] of concurrentIndexes) await client.query(sql);
  } catch (error) {
    if (inTx) await client.query('ROLLBACK').catch(() => (broken = true));
    throw error;
  } finally {
    if (locked)
      await client.query('SELECT pg_advisory_unlock(20260928)').catch(() => (broken = true));
    await client.query('RESET statement_timeout').catch(() => (broken = true));
    client.release(broken);
  }
}
/** The whole ledger, or one player's, in replay order. */
export async function events(client: pg.Pool | pg.PoolClient = db, userId?: string) {
  const r = await client.query(
    `SELECT id,user_id AS "userId",published_at AS "publishedAt",voided_at AS "voidedAt",void_reason AS "voidReason",data,
     recorded_at AS "recordedAt",created_by IS NOT NULL AS "byAdmin",created_reason AS "createdReason",voided_by IS NOT NULL AS "voidedByAdmin",replaces
     FROM events ${userId ? 'WHERE user_id=$1' : ''} ORDER BY published_at,id`,
    userId ? [userId] : [],
  );
  return r.rows.map((e) => ({ ...e, publishedAt: e.publishedAt.toISOString() })) as Event[];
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
    `SELECT i.id AS instrument_id,q.as_of AS at FROM (SELECT DISTINCT data->'instrument'->>'id' AS id FROM events WHERE data->>'type'='trade') i
     CROSS JOIN LATERAL (SELECT as_of FROM quotes WHERE instrument_id=i.id AND source='Kalshi settlement' ORDER BY as_of LIMIT 1) q`,
  );
  return Object.fromEntries(r.rows.map((x) => [x.instrument_id, x.at.toISOString()])) as Record<
    string,
    string
  >;
}
