import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { hashPassword } from '../../server/auth.ts';
import { migrate } from '../../server/db.ts';
import { Client, skip, startStack, type Stack } from './stack.ts';

const OLD_VERSION = 'a'.repeat(64);
const fee = (amount: string) => ({
  requestId: randomUUID(),
  data: { type: 'fee', amount, note: 'Integration test' },
});

describe('API', { skip }, () => {
  let stack: Stack, a: Client, b: Client, odessa: string, marlow: string;
  before(async () => {
    stack = await startStack({
      ACCEPTED_RULES_VERSIONS: OLD_VERSION,
      ALPACA_CONFIGURED: 'true',
    });
    a = new Client(stack.origin);
    b = new Client(stack.origin);
  });
  after(() => stack?.stop());

  const portfolio = async (client: Client, id: string) =>
    (await client.call('pond')).data.portfolios.find((p: { id: string }) => p.id === id);
  const setRules = (version: string) =>
    stack.db.query('UPDATE users SET rules_version=$1 WHERE id=$2', [version, odessa]);

  test('registration enforces the rules, the joining password, names and origin', async () => {
    const body = await a.registration('Odessa Quill');
    const refused = async (change: object, status: number, headers = {}) =>
      assert.equal(
        (await a.call('register', { ...body, ...change }, headers)).status,
        status,
        JSON.stringify(change),
      );
    await refused({ password: '12345', confirmPassword: '12345' }, 400);
    await refused({ acceptedRules: false }, 400);
    await refused({ rulesVersion: 'old' }, 400);
    await refused({ name: 'Admin' }, 400);
    await refused({ registrationPassword: 'wrong' }, 401);
    await refused({}, 403, { Origin: 'https://evil.invalid' });
    assert.equal((await a.call('pond')).data.me, null);

    odessa = await a.register('Odessa Quill');
    await refused({ name: 'ODESSA QUILL' }, 409);
    marlow = await b.register('Marlow Finch');
    const me = await portfolio(a, odessa);
    assert.equal(me.equity, '100');
    assert.ok(me.history.length >= 1);
    const login = { name: 'odessa quill', password: body.registrationPassword };
    assert.equal((await a.call('login', login)).status, 401);
  });

  test('new rules block writes until accepted; listed older versions still count', async () => {
    await setRules(OLD_VERSION);
    assert.equal((await a.call('pond')).data.needsRulesAcceptance, false);
    // Past the consent gate; refused only for not being an administrator.
    assert.equal((await a.call('marks?x=1', {})).status, 403);
    await setRules('outdated');
    assert.equal((await a.call('pond')).data.needsRulesAcceptance, true);
    for (const route of ['events?x=1', '%65vents?x=1', 'marks?x=1', 'void-trade?x=1'])
      assert.equal((await a.call(route, fee('1'))).status, 409, route);
    const { version } = (await a.call('rules')).data;
    for (const body of [
      { acceptedRules: false, rulesVersion: version },
      { acceptedRules: true, rulesVersion: 'outdated' },
    ])
      assert.equal((await a.call('accept-rules', body)).status, 400);
    const accept = { acceptedRules: true, rulesVersion: version };
    assert.equal((await a.call('accept-rules', accept)).status, 200);
    assert.equal((await a.call('pond')).data.needsRulesAcceptance, false);
    assert.equal((await a.call('market-status')).data.alpacaConfigured, true);
  });

  test('entries are idempotent', async () => {
    const entry = fee('1');
    assert.equal((await a.call('events', entry)).status, 200);
    assert.equal((await a.call('events', entry)).status, 200);
    const changed = { ...entry, data: { ...entry.data, amount: '2' } };
    assert.equal((await a.call('events', changed)).status, 409);
    assert.equal((await portfolio(a, odessa)).equity, '99');
  });

  test('a rebuy is recorded once, by the API or by the restricted worker', async () => {
    const rebuys = async () =>
      (
        await stack.db.query(
          "SELECT data->>'amount' AS amount FROM events WHERE user_id=$1 AND data->>'type'='rebuy' ORDER BY published_at",
          [marlow],
        )
      ).rows.map((r) => r.amount);
    const entry = fee('85');
    assert.equal((await b.call('events', entry)).status, 200);
    assert.equal((await b.call('events', entry)).status, 200);
    const p = await portfolio(b, marlow);
    assert.deepEqual(
      [p.cash, p.capital, p.profit, p.rebuyTotal, p.buyInNumber],
      ['100', '185', '-85', '85', 2],
    );
    const manual = {
      requestId: randomUUID(),
      data: { type: 'rebuy', amount: '85', note: '' },
    };
    assert.equal((await b.call('events', manual)).status, 400);

    await stack.db.query(
      'INSERT INTO events(id,user_id,request_id,data) VALUES(gen_random_uuid(),$1,gen_random_uuid(),\'{"type":"fee","amount":"90","note":""}\')',
      [marlow],
    );
    await Promise.all([stack.worker(), stack.worker(), stack.worker()]);
    await stack.worker();
    assert.deepEqual(await rebuys(), ['85', '90']);
  });

  test('application roles cannot exceed their grants, and setup can run again', async () => {
    await stack.setup();
    const denied = async (role: string, statement: string) => {
      const client = await stack.db.connect();
      try {
        await client.query(`SET ROLE ${role}`);
        await assert.rejects(client.query(statement), /permission denied|must be owner/, statement);
      } finally {
        await client.query('RESET ROLE');
        client.release();
      }
    };
    await denied('trout_api', 'CREATE TABLE forbidden(id int)');
    await denied('trout_api', "UPDATE users SET role='admin'");
    await denied('trout_api', 'DELETE FROM events');
    await denied('trout_api', 'ALTER TABLE events ADD COLUMN broken text');
    await denied('trout_worker', 'SELECT password_hash FROM users');
    await denied('trout_worker', 'UPDATE events SET voided_at=now()');
    const privileged = await stack.db.query(
      "SELECT rolname FROM pg_roles WHERE rolname IN ('trout_api','trout_worker') AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)",
    );
    assert.equal(privileged.rowCount, 0);
    assert.equal((await a.call('pond')).data.me.id, odessa);
  });

  test('public profiles page through every trade and expose nothing private', async () => {
    const insert = async (userId: string, count: number) => {
      for (let i = 0; i < count; i++) {
        const data = {
          type: 'trade',
          quantity: i % 2 ? '1' : '-1',
          price: '1',
          fee: '0',
          platform: 'Fixture exchange',
          executedAt: new Date().toISOString(),
          note: 'PRIVATE NOTE',
          instrument: {
            id: 'fixture:stock',
            label: 'Fixture Stock',
            kind: 'stock',
            multiplier: '1',
            provider: 'manual',
            providerId: '',
          },
        };
        // Microsecond neighbours: the cursor must not round them together.
        await stack.db.query(
          `INSERT INTO events(id,user_id,request_id,data,published_at,voided_at)
           VALUES(gen_random_uuid(),$1,gen_random_uuid(),$2,
            date_trunc('day',now()-interval '1 day')+$3*interval '1 microsecond',
            CASE WHEN $3=3 THEN now() END)`,
          [userId, data, i],
        );
      }
    };
    await insert(odessa, 121);
    await insert(marlow, 1);
    const expected = (
      await stack.db.query(
        "SELECT id FROM events WHERE user_id=$1 AND data->>'type'='trade' ORDER BY published_at DESC,id DESC",
        [odessa],
      )
    ).rows.map((r) => r.id);

    const anonymous = new Client(stack.origin);
    const seen: string[] = [];
    let cursor = '',
      removed = 0,
      pages = 0;
    do {
      const { data } = await anonymous.call(
        `public-profiles/${odessa}${cursor && '?before=' + cursor}`,
      );
      pages++;
      assert.deepEqual(data.person, { id: odessa, name: 'Odessa Quill' });
      assert.ok(data.trades.length <= 50);
      assert.doesNotMatch(JSON.stringify(data), /PRIVATE|password/);
      for (const trade of data.trades) {
        seen.push(trade.id);
        if (trade.voidedAt) removed++;
      }
      cursor = data.nextCursor ?? '';
    } while (cursor);
    assert.deepEqual(seen, expected);
    assert.deepEqual([seen.length, removed, pages], [121, 1, 3]);
    for (const [path, status] of [
      ['public-profiles/not-a-uuid', 400],
      ['public-profiles/' + randomUUID(), 404],
      [`public-profiles/${marlow}?before=${seen[0]}`, 400],
    ] as const)
      assert.equal((await anonymous.call(path)).status, status, path);
  });

  test('charts stay bounded and unchanged boards return 304', async () => {
    await stack.db.query(
      `INSERT INTO snapshots(user_id,at,equity,profit,stale)
       SELECT $1,now()-interval '10 days'+n*interval '1 minute',
        CASE WHEN n=3333 THEN NULL WHEN n=2222 THEN 10000 ELSE 100 END,0,n BETWEEN 4400 AND 4600
       FROM generate_series(1,10000) n`,
      [odessa],
    );
    await new Promise((done) => setTimeout(done, 5100)); // Board cache lifetime.
    const board = await a.call('public-board');
    assert.equal(board.status, 200);
    const history = board.data.portfolios.find((p: { id: string }) => p.id === odessa).history;
    assert.ok(history.length <= 720, String(history.length));
    assert.ok(history.some((h: { equity: string }) => h.equity === '10000'));
    assert.ok(history.some((h: { equity: string | null }) => h.equity === null));
    assert.ok(history.some((h: { stale: boolean }) => h.stale));
    assert.deepEqual(Object.keys(board.data).sort(), [
      'chances',
      'portfolios',
      'sandbox',
      'serverTime',
    ]);
    assert.equal(board.data.chances, null);
    for (const p of board.data.portfolios)
      assert.deepEqual(Object.keys(p).sort(), [
        'buyInNumber',
        'equity',
        'history',
        'holdings',
        'id',
        'invested',
        'name',
        'prizeValue',
        'profit',
        'rebuys',
        'uncommittedCash',
      ]);
    const etag = board.headers.get('etag')!;
    assert.equal((await a.call('public-board', undefined, { 'If-None-Match': etag })).status, 304);
  });

  test('a short legacy password must be replaced, once, and ends old sessions', async () => {
    await stack.db.query('UPDATE users SET password_hash=$1 WHERE id=$2', [
      await hashPassword('old'),
      odessa,
    ]);
    const fresh = new Client(stack.origin);
    const login = (password: string) => fresh.call('login', { name: 'Odessa Quill', password });
    assert.equal((await login('bad')).status, 401);
    const upgrade = await login('old');
    assert.equal(upgrade.data.passwordUpgradeRequired, true);
    assert.equal((await fresh.call('pond')).data.me, null);
    const reset = (password: string) =>
      fresh.call('reset-password', { token: upgrade.data.token, password });
    assert.equal((await reset('short')).status, 400);
    assert.equal((await reset('123456')).status, 200);
    assert.equal((await reset('123456')).status, 400);
    assert.equal((await a.call('pond')).data.me, null);
    assert.equal((await login('123456')).status, 200);
    assert.equal((await fresh.call('logout', {})).status, 200);
    assert.equal((await fresh.call('pond')).data.me, null);
  });

  test('an administrator can record a reviewed price', async () => {
    const admin = new Client(stack.origin);
    assert.equal(
      (await admin.call('login', { name: 'Marlow Finch', password: 'aaaaaa' })).status,
      200,
    );
    await stack.admin('promote', 'Marlow Finch');
    const mark = {
      instrumentId: 'fixture:stock',
      price: '2',
      asOf: new Date().toISOString(),
      evidence: 'Integration test evidence',
    };
    assert.equal((await admin.call('marks', mark)).status, 200);
  });

  test('migrations bypass the pool statement timeout and keep quotes writable', async () => {
    await stack.db.query('DROP INDEX quotes_settled, quotes_received');
    const tight = new pg.Pool({
      connectionString: stack.db.options.connectionString,
      max: 2,
      statement_timeout: 50,
    });
    const holder = await stack.db.connect();
    try {
      await assert.rejects(tight.query('SELECT pg_sleep(0.2)'), /statement timeout/);
      // An open transaction writing to quotes forces CREATE INDEX CONCURRENTLY to wait past 50 ms.
      await holder.query('BEGIN');
      await holder.query(
        "INSERT INTO quotes(instrument_id,price,as_of,source,quality) VALUES('fixture:stock',1,now(),'test','live')",
      );
      const migrating = migrate(tight);
      await new Promise((done) => setTimeout(done, 150));
      // A running site must still be able to write new prices while the index build waits.
      const writer = new pg.Pool({
        connectionString: stack.db.options.connectionString,
        max: 1,
        statement_timeout: 500,
      });
      try {
        await writer.query(
          "INSERT INTO quotes(instrument_id,price,as_of,source,quality) VALUES('fixture:stock',2,now(),'test','live')",
        );
      } finally {
        await writer.end();
      }
      await holder.query('COMMIT');
      await migrating;
      const valid = await stack.db.query(
        `SELECT c.relname FROM pg_class c JOIN pg_index i ON i.indexrelid=c.oid
         WHERE c.relname IN ('quotes_latest','quotes_settled','quotes_received') AND i.indisvalid`,
      );
      assert.equal(valid.rowCount, 3);
      // The connection returned to the pool must still enforce its timeout.
      await assert.rejects(tight.query('SELECT pg_sleep(0.2)'), /statement timeout/);
      // Overlapping migrations with a dropped index must serialize without deadlocking.
      await stack.db.query('DROP INDEX quotes_received');
      await Promise.all([migrate(tight), migrate(tight)]);
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
      await tight.end();
    }
  });
});
