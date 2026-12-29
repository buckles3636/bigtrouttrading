import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { rebuildSnapshots } from '../../server/snapshots.ts';
import { Client, skip, startStack, type Stack } from './stack.ts';

const HOUR = 3_600_000;
const ADMIN_PASSWORD = 'twelve-chars-long';
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const stock = (id: string) => ({
  id: `fixture:${id}`,
  label: `Fixture ${id}`,
  kind: 'stock',
  multiplier: '1',
  currency: 'USD',
  provider: 'manual',
  providerId: '',
});
const perp = {
  id: 'fixture:perp',
  label: 'Fixture perp',
  kind: 'perp',
  multiplier: '1',
  currency: 'USD',
  provider: 'coinbase_futures',
  providerId: 'FIXTURE-PERP',
};
const trade = (
  instrument: object,
  quantity: string,
  price: string,
  hours: number,
  extra: object = {},
) => ({
  type: 'trade',
  instrument,
  quantity,
  price,
  fee: '0',
  platform: 'Fixture exchange',
  executedAt: ago(hours).toISOString(),
  note: '',
  ...extra,
});
const cash = (type: string, amount: string) => ({ type, amount, note: 'Fixture cash' });

/** Everything a test needs around one running site: direct ledger fixtures and an admin. */
function fixtures(stack: Stack) {
  const { db } = stack;
  const add = async (userId: string, hours: number, data: object) =>
    (
      await db.query(
        'INSERT INTO events(id,user_id,request_id,data,published_at) VALUES(gen_random_uuid(),$1,gen_random_uuid(),$2,$3) RETURNING id',
        [userId, data, ago(hours)],
      )
    ).rows[0].id as string;
  let count = 0;
  return {
    add,
    async player(name = `Odessa Quill${'abcdefghijklmnopqrstuvwxyz'[count++]}`) {
      const id = randomUUID();
      await db.query('INSERT INTO users(id,name,name_key) VALUES($1,$2,$3)', [
        id,
        name,
        name.toLowerCase(),
      ]);
      await add(id, 240, cash('initial', '100'));
      return { id, name };
    },
    quote: (id: string, price: string, hours: number) =>
      db.query(
        "INSERT INTO quotes(instrument_id,price,as_of,source,quality,received_at) VALUES($1,$2,$3,'Fixture','market',$3)",
        [`fixture:${id}`, price, ago(hours)],
      ),
    snapshot: (userId: string, hours: number, equity: string | null) =>
      db.query(
        'INSERT INTO snapshots(user_id,at,equity,profit,stale) VALUES($1,$2,$3::numeric,$3::numeric-100,true)',
        [userId, ago(hours), equity],
      ),
    snapshots: async (userId: string) =>
      (
        await db.query(
          'SELECT equity::float AS equity,profit::float AS profit FROM snapshots WHERE user_id=$1 ORDER BY at,id',
          [userId],
        )
      ).rows,
    async admin(name = 'Pond Keeper') {
      const { stdout } = await stack.admin('create', name);
      const token = /#reset\/([a-f0-9]{64})/.exec(stdout)![1];
      const client = new Client(stack.origin);
      assert.equal(
        (await client.call('reset-password', { token, password: ADMIN_PASSWORD })).status,
        200,
      );
      assert.equal((await client.call('login', { name, password: ADMIN_PASSWORD })).status, 200);
      return client;
    },
  };
}

function corrections(admin: Client) {
  const preview = (change: object) => admin.call('admin/entries/preview', change);
  const save = (change: object, version: string, requestId: string = randomUUID()) =>
    admin.call('admin/entries', { requestId, version, change });
  return {
    preview,
    save,
    /** Previews, saves, and checks that both say the same. */
    async apply(change: object) {
      const shown = await preview(change);
      assert.equal(shown.status, 200, JSON.stringify(shown.data));
      const saved = await save(change, shown.data.version);
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
      assert.deepEqual(saved.data, shown.data);
      return saved.data;
    },
  };
}

const ADMIN_READS = [
  'admin/entries',
  'admin/players',
  'admin/instruments',
  'admin/log',
  'admin/mail',
];
const ADMIN_WRITES = ['admin/entries', 'admin/entries/preview', 'admin/reset-link', 'marks'];

describe('admin account and corrections', { skip }, () => {
  let stack: Stack, f: ReturnType<typeof fixtures>, admin: Client;
  let apply: ReturnType<typeof corrections>['apply'],
    preview: ReturnType<typeof corrections>['preview'],
    save: ReturnType<typeof corrections>['save'];
  before(async () => {
    stack = await startStack();
    f = fixtures(stack);
    admin = await f.admin();
    ({ apply, preview, save } = corrections(admin));
  });
  after(() => stack?.stop());

  const pond = async (client = admin) => (await client.call('pond')).data;
  const portfolio = async (id: string) =>
    (await pond()).portfolios.find((p: { id: string }) => p.id === id);
  /** Fixtures bypass the server, so its short board cache has to be dropped: any correction does that. */
  const refreshBoard = async () => {
    const { id } = await f.player();
    const at = ago(1).toISOString();
    await apply({ action: 'create', userId: id, at, data: cash('income', '1'), reason: 'Refresh' });
  };
  const ledger = async (userId: string) =>
    (
      await stack.db.query(
        'SELECT * FROM events WHERE user_id=$1 ORDER BY published_at,recorded_at NULLS FIRST,id',
        [userId],
      )
    ).rows;

  test('an admin account needs a long password and signs out after 12 hours', async () => {
    const { stdout } = await stack.admin('create', 'Second Keeper');
    const token = /#reset\/([a-f0-9]{64})/.exec(stdout)![1];
    const client = new Client(stack.origin);
    assert.deepEqual((await client.call('reset-check', { token })).data, {
      name: 'Second Keeper',
      minLength: 12,
    });
    assert.equal(
      (await client.call('reset-password', { token, password: 'eleven-char' })).status,
      400,
    );
    assert.equal(
      (await client.call('reset-password', { token, password: ADMIN_PASSWORD })).status,
      200,
    );
    const login = { name: 'Second Keeper', password: ADMIN_PASSWORD };
    assert.equal((await client.call('login', login)).status, 200);
    assert.match(client.setCookies.join(), /trout_session=.*Max-Age=43200/);
    assert.equal((await pond(client)).me.role, 'admin');
    await stack.db.query("UPDATE sessions SET created_at=now()-interval '12 hours 1 minute'");
    assert.equal((await pond(client)).me, null);
    await stack.db.query('UPDATE sessions SET created_at=now()');
    await assert.rejects(stack.admin('create', 'Second Keeper'), /taken/);
  });

  test('setup makes an admin only when there is none', async () => {
    assert.equal((await stack.admin('create', 'Second Keeper', '--if-none')).stdout, '');
    await assert.rejects(stack.admin('create', 'Pond Keeper'), /That name is taken/);
  });

  test('an admin account does not take part and appears nowhere', async () => {
    const { me, needsRulesAcceptance } = await pond();
    assert.deepEqual([me.player, needsRulesAcceptance], [false, false]);
    const entry = { requestId: randomUUID(), data: cash('income', '5') };
    assert.equal((await admin.call('events', entry)).status, 403);
    await stack.worker();
    assert.deepEqual(await f.snapshots(me.id), []);
    const visitor = new Client(stack.origin);
    for (const path of ['pond', 'public-board'])
      assert.doesNotMatch(JSON.stringify((await visitor.call(path)).data), /Keeper/, path);
    for (const path of [`public-profiles/${me.id}`, `public-profiles/${me.id}/history`])
      assert.equal((await visitor.call(path)).status, 404, path);
    const listed = (await admin.call('admin/players')).data.players;
    assert.ok(!listed.some((p: { name: string }) => p.name.includes('Keeper')));
  });

  test('a player can be the admin too', async () => {
    const both = new Client(stack.origin);
    const id = await both.register('Juniper Vance', 'short1');
    await stack.admin('promote', 'Juniper Vance');
    assert.equal((await both.call('admin/players')).status, 200);
    const entry = { requestId: randomUUID(), data: cash('income', '5') };
    assert.equal((await both.call('events', entry)).status, 200);
    assert.equal((await portfolio(id)).equity, '105');
    // The short password still opens the account, but only to replace it.
    const again = await both.call('login', { name: 'Juniper Vance', password: 'short1' });
    assert.equal(again.data.passwordUpgradeRequired, true);
  });

  test('every admin route refuses visitors and players', async () => {
    const player = new Client(stack.origin);
    await player.register('Ines Calloway');
    for (const client of [new Client(stack.origin), player]) {
      for (const path of ADMIN_READS) assert.equal((await client.call(path)).status, 403, path);
      for (const path of ADMIN_WRITES)
        assert.equal((await client.call(path, {})).status, 403, path);
    }
    for (const path of ADMIN_READS) assert.equal((await admin.call(path)).status, 200, path);
    for (const path of ADMIN_WRITES)
      assert.equal(
        (await admin.call(path, {}, { Origin: 'https://evil.invalid' })).status,
        403,
        path,
      );
  });

  test('editing an opening trade corrects cash, value and rank, and touches nobody else', async () => {
    const [a, b] = [await f.player(), await f.player()];
    await f.quote('EDIT', '7', 1);
    const wrong = await f.add(a.id, 100, trade(stock('EDIT'), '10', '5', 100));
    await f.add(b.id, 90, trade(stock('EDIT'), '4', '5', 90));
    await refreshBoard();
    const others = JSON.stringify(await ledger(b.id)),
      otherBefore = await portfolio(b.id);
    // 50 cash + 10 × 7 = 120. At the right price of 4: 60 + 70 = 130.
    const effect = await apply({
      action: 'edit',
      entryId: wrong,
      data: trade(stock('EDIT'), '10', '4', 100),
      reason: 'Fill was at 4',
    });
    assert.deepEqual(
      [effect.before.value, effect.before.profit, effect.after.value, effect.after.profit],
      ['120', '20', '130', '30'],
    );
    assert.equal(effect.rebuy, null);
    const [, voided, replacement] = await ledger(a.id);
    // The original keeps every value it had; only the void columns are filled in.
    assert.deepEqual(
      [voided.id, voided.data.price, voided.void_reason],
      [wrong, '5', 'Fill was at 4'],
    );
    assert.ok(voided.voided_by);
    assert.equal(replacement.replaces, wrong);
    assert.equal(replacement.published_at.getTime(), voided.published_at.getTime());
    assert.ok(replacement.recorded_at.getTime() > Date.now() - HOUR);
    const p = await portfolio(a.id);
    assert.deepEqual([p.cash, p.equity, p.profit], ['60', '130', '30']);
    assert.equal(JSON.stringify(await ledger(b.id)), others);
    const { history: _h, ...now } = await portfolio(b.id),
      { history: _o, ...then } = otherBefore;
    assert.deepEqual(now, then);
  });

  test('deleting and adding a close moves realised profit exactly', async () => {
    const { id } = await f.player();
    await f.quote('CLOSE', '8', 1);
    await f.add(id, 50, trade(stock('CLOSE'), '10', '5', 50));
    const close = await f.add(id, 40, trade(stock('CLOSE'), '-10', '6', 40, { fee: '1' }));
    await refreshBoard();
    assert.equal((await portfolio(id)).equity, '109');
    // Without the sale the ten units are still held: 50 + 10 × 8.
    const removed = await apply({ action: 'delete', entryId: close, reason: 'Never sold' });
    assert.deepEqual([removed.before.value, removed.after.value], ['109', '130']);
    // Six sold at 7 two days ago: 50 + 42 + 4 × 8.
    const added = await apply({
      action: 'create',
      userId: id,
      data: trade(stock('CLOSE'), '-6', '7', 39),
      reason: 'Forgotten sale',
    });
    assert.deepEqual([added.before.value, added.after.value], ['130', '124']);
    const p = await portfolio(id);
    assert.deepEqual([p.cash, p.holdings[0].quantity, p.holdings[0].realized], ['92', '4', '12']);
    const entries = await ledger(id);
    assert.equal(entries.at(-1).published_at.toISOString(), entries.at(-1).data.executedAt);
  });

  test('a reversal through zero can be edited', async () => {
    const { id } = await f.player();
    await f.quote('REV', '3', 1);
    await f.add(id, 30, trade(stock('REV'), '10', '5', 30));
    const reversal = await f.add(id, 20, trade(stock('REV'), '-15', '4', 20));
    // 100 − 50 + 60 = 110 cash, short 5 at 3 = 95.
    const effect = await apply({
      action: 'edit',
      entryId: reversal,
      data: trade(stock('REV'), '-12', '4', 20),
      reason: 'Sold twelve',
    });
    // 100 − 50 + 48 = 98 cash, short 2 at 3 = 92.
    assert.deepEqual([effect.before.value, effect.after.value], ['95', '92']);
    assert.equal((await portfolio(id)).holdings[0].quantity, '-2');
  });

  test('removing a buy warns about the short it leaves behind', async () => {
    const { id } = await f.player();
    await f.quote('SHORT', '5', 1);
    const buy = await f.add(id, 30, trade(stock('SHORT'), '3', '5', 30));
    await f.add(id, 20, trade(stock('SHORT'), '-3', '6', 20));
    const { data } = await preview({ action: 'delete', entryId: buy, reason: 'Duplicate' });
    assert.match(data.warnings.join(), /short 3 of Fixture SHORT/);
    // Nothing of a preview is kept.
    assert.ok((await ledger(id)).every((e) => !e.voided_at));
    const count = 'SELECT count(*)::int AS n FROM admin_actions WHERE user_id=$1';
    assert.equal((await stack.db.query(count, [id])).rows[0].n, 0);
  });

  test('a correction can set off a rebuy, and rebuys can be edited and removed', async () => {
    const { id } = await f.player();
    const fee = await f.add(id, 20, cash('fee', '10'));
    const effect = await apply({
      action: 'edit',
      entryId: fee,
      data: cash('fee', '85'),
      reason: 'Fee was 85',
    });
    assert.deepEqual(
      [effect.before.value, effect.after.value, effect.after.profit, effect.rebuy],
      ['90', '100', '-85', '85'],
    );
    assert.match(effect.warnings.join(), /automatic rebuy of \$85\.00/);
    const rebuy = (await ledger(id)).at(-1);
    assert.equal(rebuy.data.type, 'rebuy');

    // With the fee back at 10 the rebuy is one too many.
    const [, , corrected] = await ledger(id);
    const back = await apply({
      action: 'edit',
      entryId: corrected.id,
      data: cash('fee', '10'),
      reason: 'It was 10 after all',
    });
    assert.deepEqual([back.after.value, back.after.profit], ['175', '-10']);
    assert.match(back.warnings.join(), /later rebuy/);
    const smaller = await apply({
      action: 'edit',
      entryId: rebuy.id,
      data: { ...rebuy.data, amount: '50' },
      reason: 'Paid 50',
    });
    assert.deepEqual([smaller.after.value, smaller.after.profit], ['140', '-10']);
    const gone = await apply({
      action: 'delete',
      entryId: (await ledger(id)).at(-1).id,
      reason: 'No rebuy needed',
    });
    assert.deepEqual([gone.after.value, gone.after.profit, gone.rebuy], ['90', '-10', null]);
    assert.equal((await portfolio(id)).rebuys, 0);
  });

  test('cash entries can be added, but the whole history has to stay possible', async () => {
    const { id } = await f.player();
    const out = await f.add(id, 50, cash('withdrawal', '30'));
    await f.add(id, 40, cash('return', '30'));
    const refused = await preview({ action: 'delete', entryId: out, reason: 'Not withdrawn' });
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /Return exceeds/);
    const smaller = {
      action: 'edit',
      entryId: out,
      data: cash('withdrawal', '29'),
      reason: 'Less',
    };
    assert.equal((await save(smaller, 'whatever')).status, 409);
    assert.equal((await preview(smaller)).status, 400);
    const income = { action: 'create', userId: id, data: cash('income', '7'), reason: 'Dividend' };
    assert.equal((await preview(income)).status, 400);
    const effect = await apply({ ...income, at: ago(45).toISOString() });
    assert.equal(effect.after.value, '107');
    assert.deepEqual(
      (await ledger(id)).map((e) => e.data.type),
      ['initial', 'withdrawal', 'income', 'return'],
    );
  });

  test('entries added for the same moment keep the order they were added in', async () => {
    const { id } = await f.player();
    const at = ago(10).toISOString();
    for (const amount of ['1', '2', '3'])
      await apply({
        action: 'create',
        userId: id,
        at,
        data: cash('income', amount),
        reason: 'Batch',
      });
    assert.deepEqual(
      (await ledger(id)).slice(1).map((e) => e.data.amount),
      ['1', '2', '3'],
    );
    // A trade from before the player joined counts from the stake on.
    await apply({
      action: 'create',
      userId: id,
      at: ago(400).toISOString(),
      data: cash('income', '9'),
      reason: 'Early',
    });
    assert.deepEqual(
      (await ledger(id)).map((e) => e.data.amount),
      ['100', '9', '1', '2', '3'],
    );
  });

  test('the starting stake is untouchable and entries keep their type and contract', async () => {
    const { id } = await f.player();
    const [initial] = await ledger(id);
    const fee = await f.add(id, 5, cash('fee', '1'));
    await f.add(id, 5, trade(stock('KEY'), '1', '1', 5));
    for (const [change, status] of [
      [{ action: 'delete', entryId: initial.id }, 403],
      [{ action: 'edit', entryId: initial.id, data: cash('initial', '500') }, 403],
      [{ action: 'create', userId: id, data: cash('initial', '100') }, 403],
      [{ action: 'edit', entryId: fee, data: cash('income', '1') }, 400],
      [{ action: 'delete', entryId: randomUUID() }, 404],
      [{ action: 'delete', entryId: fee, reason: ' ' }, 400],
      [
        {
          action: 'create',
          userId: id,
          data: trade({ ...stock('KEY'), kind: 'crypto' }, '1', '1', 5),
        },
        400,
      ],
      [{ action: 'create', userId: id, data: trade(stock('KEY'), '1', '1', 24 * 40) }, 400],
      [
        { action: 'create', userId: (await pond()).me.id, data: trade(stock('KEY'), '1', '1', 5) },
        400,
      ],
    ] as const)
      assert.equal(
        (await preview({ reason: 'Because', ...change })).status,
        status,
        JSON.stringify(change),
      );
  });

  test('wrong contract details can be corrected and no longer block the right ones', async () => {
    const owner = new Client(stack.origin);
    const id = await owner.register('Rufus Eddy');
    const wrong = await f.add(id, 5, trade(stock('META'), '2', '3', 5));
    const right = { ...stock('META'), kind: 'etf' };
    await apply({
      action: 'edit',
      entryId: wrong,
      data: trade(right, '2', '3', 5),
      reason: 'It is a fund',
    });
    const entry = { requestId: randomUUID(), data: trade(right, '1', '3', 0) };
    assert.equal((await owner.call('events', entry)).status, 200);
  });

  test('saving twice changes once, and a stale form is refused', async () => {
    const { id } = await f.player();
    const fee = await f.add(id, 5, cash('fee', '10'));
    const change = { action: 'edit', entryId: fee, data: cash('fee', '4'), reason: 'Lower fee' };
    const { version } = (await preview(change)).data;
    const requestId = randomUUID();
    const [first, second] = await Promise.all([
      save(change, version, requestId),
      save(change, version, requestId),
    ]);
    assert.deepEqual([first.status, second.status], [200, 200]);
    assert.deepEqual(first.data, second.data);
    assert.equal((await ledger(id)).length, 3);
    const other = { ...change, data: cash('fee', '5') };
    assert.equal((await save(other, version, requestId)).status, 409);
    // The form still shows the entry that has been replaced.
    const stale = await preview(change);
    assert.equal(stale.status, 409);
    assert.match(stale.data.error, /since you opened it/);
    // Something else of this player changed between preview and save.
    const current = (await ledger(id)).at(-1).id;
    const drop = { action: 'delete', entryId: current, reason: 'No fee' };
    const shown = (await preview(drop)).data;
    await f.add(id, 1, cash('income', '1'));
    assert.equal((await save(drop, shown.version)).status, 409);
    assert.equal((await portfolio(id)).equity, '97');
  });

  test('only the leverage check can be overridden, knowingly and on the record', async () => {
    const { id } = await f.player();
    await f.quote('perp', '100', 25);
    const open = await f.add(id, 20, trade(perp, '1', '100', 20, { leverage: '2' }));
    const change = {
      action: 'edit',
      entryId: open,
      data: trade(perp, '3', '100', 20, { leverage: '2' }),
      reason: 'Three contracts',
    };
    const shown = (await preview(change)).data;
    assert.match(shown.leverage, /requires \$150\.00 margin/);
    const refused = await save(change, shown.version);
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /Leverage rule/);
    assert.equal((await ledger(id)).length, 2);
    const saved = await save({ ...change, overrideLeverage: true }, shown.version);
    assert.equal(saved.status, 200);
    const [entry] = (await admin.call('admin/log')).data.actions;
    assert.equal(entry.request.overrideLeverage, true);
    assert.match(entry.details.leverage, /Leverage rule/);
  });

  test('the log lists every action, newest first, without secrets', async () => {
    const { id, name } = await f.player();
    const fee = await f.add(id, 5, cash('fee', '10'));
    await apply({ action: 'delete', entryId: fee, reason: 'No fee' });
    await f.add(id, 5, trade(stock('MARK'), '1', '10', 5));
    const mark = {
      instrumentId: 'fixture:MARK',
      price: '12',
      asOf: ago(0.1).toISOString(),
      evidence: 'Broker statement',
    };
    assert.equal((await admin.call('marks', mark)).status, 200);
    const { link, minutes } = (await admin.call('admin/reset-link', { userId: id })).data;
    assert.equal(minutes, 60);
    const token = /#reset\/([a-f0-9]{64})$/.exec(link)![1];
    const { actions } = (await admin.call('admin/log')).data;
    assert.deepEqual(
      actions.slice(0, 3).map((a: any) => [a.action, a.player, a.admin, a.reason]),
      [
        ['reset-link', name, 'Pond Keeper', null],
        ['price', null, 'Pond Keeper', 'Broker statement'],
        ['delete', name, 'Pond Keeper', 'No fee'],
      ],
    );
    assert.equal(actions[2].was.amount, '10');
    assert.ok(!JSON.stringify(actions).includes(token) && !stack.logs().includes(token));
    const visitor = new Client(stack.origin);
    const chosen = { token, password: 'my-new-password' };
    assert.equal((await visitor.call('reset-password', chosen)).status, 200);
    assert.equal((await visitor.call('login', { name, password: chosen.password })).status, 200);
    const keeper = (await pond()).me.id;
    assert.equal((await admin.call('admin/reset-link', { userId: keeper })).status, 404);
  });

  test('entries can be searched and paged', async () => {
    const { id, name } = await f.player('Wren Halloran');
    for (let i = 0; i < 55; i++) await f.add(id, 60 - i / 10, cash('income', '1'));
    const gone = await f.add(id, 1, trade(stock('SEARCH'), '1', '1', 1));
    await apply({ action: 'delete', entryId: gone, reason: 'Typo' });
    const list = async (query: string) => (await admin.call(`admin/entries?${query}`)).data;
    const first = await list(`player=${id}`);
    assert.deepEqual([first.entries.length, first.total], [50, 56]);
    const second = await list(`player=${id}&before=${first.next}`);
    assert.deepEqual([second.entries.length, second.next], [6, null]);
    assert.equal(second.entries.at(-1).data.type, 'initial');
    assert.equal((await list('q=halloran%20search')).total, 0);
    const removed = await list('q=halloran%20search&removed=1');
    assert.deepEqual(
      removed.entries.map((e: any) => [e.name, e.voidReason, e.voidedByAdmin]),
      [[name, 'Typo', true]],
    );
  });

  test('players see what was corrected, why, and the original', async () => {
    const owner = new Client(stack.origin);
    const id = await owner.register('Bram Tolliver');
    const wrong = await f.add(id, 0, trade(stock('SEEN'), '10', '5', 0.1));
    const extra = await f.add(id, 0, trade(stock('SEEN'), '1', '5', 0.1));
    await apply({
      action: 'edit',
      entryId: wrong,
      data: trade(stock('SEEN'), '10', '4', 0.1, { note: 'PRIVATE' }),
      reason: 'Fill was at 4',
    });
    const once = (await ledger(id)).find((e) => e.replaces === wrong);
    await apply({
      action: 'edit',
      entryId: once.id,
      data: trade(stock('SEEN'), '10', '3', 0.1),
      reason: 'Fill was at 3',
    });
    await apply({ action: 'delete', entryId: extra, reason: 'Entered twice' });
    const visitor = new Client(stack.origin);
    const tape = (await pond(visitor)).tape.filter(
      (e: any) => e.userId === id && e.data.type === 'trade',
    );
    const edited = tape.find((e: any) => !e.voidedAt),
      removed = tape.find((e: any) => e.voidedAt);
    assert.equal(tape.length, 2);
    assert.deepEqual(
      [edited.correction.kind, edited.correction.reason, edited.correction.original.price],
      ['edited', 'Fill was at 3', '5'],
    );
    assert.deepEqual(
      [removed.correction.kind, removed.correction.reason],
      ['removed', 'Entered twice'],
    );
    const profile = (await visitor.call(`public-profiles/${id}`)).data;
    assert.equal(profile.trades.length, 2);
    assert.deepEqual(
      profile.positions[0].corrections.map((c: any) => [c.kind, c.original.price]),
      [['edited', '5']],
    );
    assert.equal(profile.removed[0].correction.reason, 'Entered twice');
    assert.doesNotMatch(JSON.stringify(profile), /PRIVATE|created_by|Keeper/);

    // What the admin recorded, only the admin can change.
    const undo = await owner.call('void-trade', { id: edited.id, reason: 'Undo' });
    assert.equal(undo.status, 403);
  });

  test('the worker redraws the chart from what was known at each moment', async () => {
    const [a, b] = [await f.player(), await f.player()];
    const buy = await f.add(a.id, 90, trade(stock('CHART'), '10', '5', 90));
    // The player's own mistake, removed two hours later.
    const oops = await f.add(a.id, 80, cash('income', '1000'));
    await stack.db.query('UPDATE events SET voided_at=$2,void_reason=$3 WHERE id=$1', [
      oops,
      ago(78),
      'Oops',
    ]);
    for (const [hours, price] of [
      [89, '5'],
      [70, '6'],
      [50, '8'],
    ] as const)
      await f.quote('CHART', price, hours);
    // Known only from 40 hours ago, although it is dated earlier.
    await stack.db.query(
      "INSERT INTO quotes(instrument_id,price,as_of,source,quality,received_at) VALUES('fixture:CHART','7',$1,'Admin reviewed evidence','manual',$2)",
      [ago(45), ago(40)],
    );
    const recorded = [
      [100, '100'],
      [89.5, null],
      [85, '100'],
      [79, '1100'],
      [77, '100'],
      [60, '110'],
      [45, '130'],
      [30, '120'],
    ] as const;
    for (const [hours, equity] of recorded) await f.snapshot(a.id, hours, equity);
    await f.snapshot(b.id, 60, '100');

    await apply({
      action: 'edit',
      entryId: buy,
      data: trade(stock('CHART'), '10', '4', 90),
      reason: 'Fill was at 4',
    });
    const waiting = (await f.snapshots(a.id)).slice(0, -1).map((s) => s.equity);
    assert.deepEqual(waiting, [100, null, 100, 1100, 100, 110, 130, 120]);
    await stack.worker();
    const rows = (await f.snapshots(a.id)).slice(0, recorded.length);
    assert.deepEqual(
      rows.map((s) => s.equity),
      [100, null, 110, 1110, 110, 120, 140, 130],
    );
    assert.deepEqual(rows[5], { equity: 120, profit: 20 });
    assert.equal((await stack.db.query('SELECT 1 FROM snapshot_rebuilds')).rowCount, 0);
    assert.equal((await f.snapshots(b.id))[0].equity, 100);

    // The chart shows the corrected points; the player's own removal still hides its span.
    await new Promise((done) => setTimeout(done, 5100));
    const { history } = (
      await new Client(stack.origin).call(`public-profiles/${a.id}/history?range=all`)
    ).data;
    const shown = history.map((h: { equity: string | null }) => h.equity && Number(h.equity));
    assert.deepEqual(shown.slice(0, 7), [100, null, 110, 110, 120, 140, 130]);

    const removal = (await ledger(a.id)).find((e) => e.replaces === buy);
    await apply({ action: 'delete', entryId: removal.id, reason: 'Never happened' });
    await stack.worker();
    assert.deepEqual(
      (await f.snapshots(a.id)).slice(0, recorded.length).map((s) => s.equity),
      [100, 100, 100, 1100, 100, 100, 100, 100],
    );
  });

  test('an entry made while the chart is redrawn keeps its own valuation', async () => {
    const { id } = await f.player();
    await f.snapshot(id, 50, '1');
    const { db } = stack;
    let reads = 0;
    const query = async (sql: string, values: unknown[]) => {
      // Between reading the ledger and reading the valuations.
      if (/^SELECT id,at::text.* FROM snapshots/.test(sql) && !reads++) {
        await f.add(id, 0, cash('withdrawal', '30'));
        await f.snapshot(id, 0, '70');
      }
      return db.query(sql, values);
    };
    const pool = { query, connect: () => db.connect() } as unknown as typeof db;
    assert.equal(await rebuildSnapshots(pool, id, ago(60).toISOString()), 1);
    assert.ok(reads);
    assert.deepEqual(
      (await f.snapshots(id)).map((s) => s.equity),
      [100, 70],
    );
  });

  test('the database roles still cannot rewrite the ledger', async () => {
    const denied = async (role: string, statement: string) => {
      const client = await stack.db.connect();
      try {
        await client.query(`SET ROLE ${role}`);
        await assert.rejects(client.query(statement), /permission denied/, statement);
      } finally {
        await client.query('RESET ROLE');
        client.release();
      }
    };
    for (const statement of [
      'DELETE FROM events',
      "UPDATE events SET data='{}'",
      'UPDATE events SET published_at=now()',
      'UPDATE events SET created_by=NULL',
      'UPDATE events SET replaces=NULL',
      'DELETE FROM admin_actions',
      "UPDATE admin_actions SET reason=''",
      'UPDATE snapshots SET equity=0',
      'SELECT * FROM snapshot_rebuilds',
    ])
      await denied('trout_api', statement);
    for (const statement of [
      'UPDATE events SET voided_by=NULL',
      'DELETE FROM snapshots',
      'UPDATE snapshots SET at=now()',
      'SELECT * FROM admin_actions',
    ])
      await denied('trout_worker', statement);
  });
});

describe('after the competition', { skip }, () => {
  let stack: Stack;
  const end = ago(24);
  before(async () => (stack = await startStack({ COMPETITION_END: end.toISOString() })));
  after(() => stack?.stop());

  test('the board names the winner once nothing is outstanding', async () => {
    const f = fixtures(stack);
    const winner = await f.player('Winona Reel'),
      other = await f.player('Lars Losing');
    await f.add(winner.id, 90, cash('income', '500'));
    // Past the few seconds the board is held in memory.
    await new Promise((done) => setTimeout(done, 5500));
    const { chances } = (await new Client(stack.origin).call('public-board')).data;
    const chance = (id: string) => chances.players.find((p: any) => p.id === id).chance;
    assert.deepEqual([chance(winner.id), chance(other.id), chances.open], [1, 0, []]);
    await stack.db.query('DELETE FROM events WHERE user_id=ANY($1)', [[winner.id, other.id]]);
  });

  test('the admin can still correct, the players cannot', async () => {
    const f = fixtures(stack),
      admin = await f.admin();
    const { apply, preview } = corrections(admin);
    const { id, name } = await f.player();
    await f.quote('LATE', '7', 30);
    const wrong = await f.add(id, 100, trade(stock('LATE'), '10', '5', 100));
    const fee = await f.add(id, 90, cash('fee', '1'));
    await f.snapshot(id, 26, '119');

    const { link } = (await admin.call('admin/reset-link', { userId: id })).data;
    const owner = new Client(stack.origin);
    const password = 'my-new-password';
    await owner.call('reset-password', { token: link.split('#reset/')[1], password });
    assert.equal((await owner.call('login', { name, password })).status, 200);
    await stack.db.query('UPDATE users SET rules_version=$1 WHERE id=$2', [
      (await owner.call('rules')).data.version,
      id,
    ]);
    const undo = { id: wrong, reason: 'Too late' };
    assert.equal((await owner.call('void-trade', undo)).status, 403);

    const effect = await apply({
      action: 'edit',
      entryId: wrong,
      data: trade(stock('LATE'), '10', '4', 100),
      reason: 'Fill was at 4',
    });
    assert.deepEqual([effect.before.value, effect.after.value], ['119', '129']);
    assert.match(effect.warnings.join(), /final standings/);
    await stack.worker();
    // The last point is corrected in place; the chart does not grow past the end.
    assert.deepEqual(await f.snapshots(id), [{ equity: 129, profit: 29 }]);

    const ruin = await apply({
      action: 'edit',
      entryId: fee,
      data: cash('fee', '115'),
      reason: 'Fee was 115',
    });
    assert.deepEqual([ruin.after.value, ruin.rebuy], ['15', null]);
    assert.match(ruin.warnings.join(), /no rebuy is added/);

    const late = {
      action: 'create',
      userId: id,
      data: trade(stock('LATE'), '1', '1', 1),
      reason: 'After the end',
    };
    assert.equal((await preview(late)).status, 400);
  });
});
