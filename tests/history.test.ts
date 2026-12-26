// Needs a disposable database: TEST_DATABASE_URL=postgres://... node --test tests/history.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { chartHistory, historyQuery } from '../server/chart-history.ts';
import { settlementTimes } from '../server/db.ts';
const url = process.env.TEST_DATABASE_URL;
test(
  'history sampling in PostgreSQL',
  { skip: !url && 'TEST_DATABASE_URL is not set' },
  async (t) => {
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    // Temporary tables shadow the real ones for this connection only.
    await db.query(`CREATE TEMP TABLE snapshots(id serial,user_id int,at timestamptz,equity numeric,profit numeric,stale boolean DEFAULT false);
  CREATE TEMP TABLE events(user_id int,published_at timestamptz,voided_at timestamptz,voided_by int)`);
    const T0 = Date.parse('2026-10-01T00:00:00Z');
    const sample = async (rows: [number, number | null, number?, boolean?][], buckets: number) => {
      await db.query('TRUNCATE snapshots');
      for (const [m, equity, profit, stale] of rows)
        await db.query(
          'INSERT INTO snapshots(user_id,at,equity,profit,stale) VALUES(1,$1,$2,$3,$4)',
          [
            new Date(T0 + m * 60000),
            equity,
            equity === null ? null : (profit ?? equity - 100),
            stale ?? false,
          ],
        );
      return (await db.query(historyQuery(buckets))).rows.map((r) => ({
        m: (r.at - T0) / 60000,
        v: r.equity === null ? null : Number(r.equity),
        stale: r.stale,
        high: r.high === null ? null : Number(r.high),
        low: r.low === null ? null : Number(r.low),
      }));
    };
    try {
      await t.test('one close per slice, with the true high and low kept aside', async () => {
        const r = await sample(
          Array.from({ length: 100 }, (_, i) => [
            i,
            i === 42 ? 500 : i === 43 ? 20.5 : 100 + i / 10,
          ]),
          10,
        );
        assert.equal(r.length, 10);
        assert.deepEqual(
          r.map((p) => p.m),
          [9, 19, 29, 39, 49, 59, 69, 79, 89, 99],
        );
        assert.equal(r[4].v, 104.9);
        assert.equal(Math.max(...r.map((p) => p.high!)), 500);
        assert.equal(Math.min(...r.map((p) => p.low!)), 20.5);
      });
      await t.test('a gap keeps its real edges and is never bridged', async () => {
        const r = await sample(
          Array.from({ length: 100 }, (_, i) => [i, i >= 33 && i <= 36 ? null : 100]),
          10,
        );
        assert.deepEqual(
          r.filter((p) => p.m >= 29 && p.m <= 39).map((p) => [p.m, p.v]),
          [
            [29, 100],
            [32, 100],
            [33, null],
            [37, 100],
            [39, 100],
          ],
        );
        const long = await sample(
          Array.from({ length: 100 }, (_, i) => [i, i >= 33 && i <= 66 ? null : 100]),
          10,
        );
        assert.ok(long.filter((p) => p.m >= 33 && p.m <= 66).every((p) => p.v === null));
      });
      await t.test('a flickering slice counts as missing and stays bounded', async () => {
        const r = await sample(
          Array.from({ length: 100 }, (_, i) => [i, i % 2 ? null : 100]),
          5,
        );
        assert.equal(r.length, 5);
        assert.ok(r.every((p) => p.v === null));
      });
      await t.test('a rebuy keeps both sides, but rounding dust does not', async () => {
        const r = await sample(
          Array.from({ length: 100 }, (_, i) => (i < 55 ? [i, 60, -40] : [i, 100, -81])),
          4,
        );
        assert.deepEqual(
          r.filter((p) => p.m > 49 && p.m < 60).map((p) => [p.m, p.v]),
          [
            [54, 60],
            [55, 100],
          ],
        );
        await db.query('UPDATE snapshots SET profit=profit+(id%3)*1e-15');
        assert.equal((await db.query(historyQuery(4))).rows.length, r.length);
      });
      await t.test('a slice is stale only when all of it is', async () => {
        const r = await sample(
          Array.from({ length: 40 }, (_, i) => [i, 100, 0, i >= 10 && i < 25]),
          4,
        );
        assert.deepEqual(
          r.map((p) => p.stale),
          [false, true, false, false],
        );
      });
      await t.test('single and voided valuations', async () => {
        assert.equal((await sample([[0, 100]], 10)).length, 1);
        await db.query('INSERT INTO events VALUES(1,$1,$2)', [
          new Date(T0 + 5 * 60000),
          new Date(T0 + 8 * 60000),
        ]);
        assert.deepEqual(
          (
            await sample(
              Array.from({ length: 10 }, (_, i) => [i, 100]),
              10,
            )
          ).map((p) => p.m),
          [0, 1, 2, 3, 4, 8, 9],
        );
      });
    } finally {
      await db.end();
    }
  },
);

test(
  'chart points are kept until they are due or the ledger changes',
  { skip: !url && 'TEST_DATABASE_URL is not set' },
  async (t) => {
    const db = new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 });
    try {
      await db.query(`CREATE TEMP TABLE snapshots(id serial,user_id uuid,at timestamptz,equity numeric,profit numeric,stale boolean DEFAULT false);
  CREATE TEMP TABLE events(user_id uuid,published_at timestamptz,voided_at timestamptz,voided_by uuid);
  CREATE TEMP TABLE snapshot_rebuilds(id serial,user_id uuid)`);
      const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
      const T0 = Date.parse('2026-10-01T00:00:00Z');
      let minute = 0;
      const snapshot = (user: string, equity: number) =>
        db.query('INSERT INTO snapshots(user_id,at,equity,profit) VALUES($1,$2,$3,0)', [
          user,
          new Date(T0 + minute++ * 60000),
          equity,
        ]);
      const entry = (user: string) =>
        db.query('INSERT INTO events VALUES($1,$2)', [user, new Date(T0)]);
      for (const user of [a, b]) {
        await entry(user);
        await snapshot(user, 100);
      }
      t.mock.timers.enable({ apis: ['Date'], now: T0 });
      const read = chartHistory(db);
      const last = async (user: string) => Number((await read()).get(user)!.at(-1)!.equity);
      assert.equal(await last(a), 100);

      await snapshot(a, 101);
      await snapshot(b, 101);
      assert.equal(await last(a), 100);
      await entry(a);
      assert.equal(await last(a), 101);
      assert.equal(await last(b), 100);

      // Due: this request still gets the old points, a later one the new ones.
      t.mock.timers.tick(61000);
      assert.equal(await last(b), 100);
      while ((await last(b)) === 100) await new Promise((done) => setTimeout(done, 5));
      assert.equal(await last(b), 101);

      // Too old to show, so waited for.
      await snapshot(b, 102);
      t.mock.timers.tick(301000);
      assert.equal(await last(b), 102);

      // An admin correction: the points change when the worker is done.
      await db.query('INSERT INTO snapshot_rebuilds(user_id) VALUES($1)', [b]);
      assert.equal(await last(b), 102);
      await db.query('UPDATE snapshots SET equity=equity+10 WHERE user_id=$1', [b]);
      assert.equal(await last(b), 102);
      await db.query('DELETE FROM snapshot_rebuilds');
      assert.equal(await last(b), 112);

      await db.query('UPDATE events SET voided_at=$2 WHERE user_id=$1', [
        b,
        new Date(T0 + 86400000),
      ]);
      assert.equal((await read()).get(b)!.length, 0);
    } finally {
      await db.end();
    }
  },
);
test(
  'settlement dates come from the first settlement quote of each traded contract',
  { skip: !url && 'TEST_DATABASE_URL is not set' },
  async () => {
    const db = new pg.Pool({ connectionString: url, max: 1 });
    try {
      await db.query(`CREATE TEMP TABLE events(data jsonb);
  CREATE TEMP TABLE quotes(id serial,instrument_id text,as_of timestamptz,source text);
  INSERT INTO events VALUES('{"type":"initial"}'),('{"type":"trade","instrument":{"id":"A"}}'),('{"type":"trade","instrument":{"id":"A"}}'),('{"type":"trade","instrument":{"id":"B"}}'),('{"type":"trade","instrument":{"id":"C"}}');
  INSERT INTO quotes(instrument_id,as_of,source) VALUES('A','2026-10-03Z','Kalshi settlement'),('A','2026-10-02Z','Kalshi settlement'),('A','2026-10-01Z','Kalshi'),('B','2026-10-01Z','Kalshi'),('C','2026-10-05Z','Kalshi settlement')`);
      assert.deepEqual(await settlementTimes(db), {
        A: '2026-10-02T00:00:00.000Z',
        C: '2026-10-05T00:00:00.000Z',
      });
    } finally {
      await db.end();
    }
  },
);
