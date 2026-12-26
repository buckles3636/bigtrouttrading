import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { hashToken } from '../../server/auth.ts';
import { fakeSmtp } from './fake-smtp.ts';
import { Client, skip, startStack, type Stack } from './stack.ts';

const PASSWORD = 'first-password';

async function until<T>(check: () => T | Promise<T>, what: string, ms = 15000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const result = await check();
    if (result) return result;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error('Timed out waiting for ' + what);
}

describe('email and password reset', { skip }, () => {
  let stack: Stack, smtp: Awaited<ReturnType<typeof fakeSmtp>>;
  let count = 0;
  const secrets = new Set<string>();

  before(async () => {
    [stack, smtp] = await Promise.all([startStack({ MAIL_CONFIGURED: 'true' }), fakeSmtp()]);
  });
  after(() => Promise.all([stack?.stop(), smtp?.stop()]));
  beforeEach(async () => {
    smtp.received.length = 0;
    smtp.state.recipientReply = '250 OK';
    smtp.state.signIns = 0;
    await stack.db.query('DELETE FROM mail_outbox; DELETE FROM mail_log');
    await stack.db.query(
      'UPDATE mail_status SET stopped=false,last_success_at=NULL,last_error=NULL,last_error_at=NULL,auth_failures=0,auth_failed_at=NULL',
    );
  });

  const outbox = async () =>
    (await stack.db.query('SELECT * FROM mail_outbox ORDER BY next_attempt_at')).rows;
  const status = async () => (await stack.db.query('SELECT * FROM mail_status')).rows[0];
  const linkIn = (text: string, kind: string) => {
    const token = new RegExp(`${stack.origin}/#${kind}/([a-f0-9]{64})\n`).exec(text)?.[1];
    assert.ok(token, text);
    secrets.add(token);
    return token;
  };
  const letters = (n: number) =>
    n
      .toString(26)
      .split('')
      .map((c) => String.fromCharCode(97 + parseInt(c, 26)))
      .join('');

  /** A signed-in player whose address is confirmed, unless told otherwise. */
  async function player({ confirmed = true } = {}) {
    const client = new Client(stack.origin);
    const name = `Odessa Quill${letters(++count + 26)}`,
      email = `player${count}@inbox.test`;
    secrets.add(email);
    const body = { ...(await client.registration(name, PASSWORD)), email };
    assert.equal((await client.call('register', body)).status, 200);
    const { me } = (await client.call('pond')).data;
    if (confirmed)
      await stack.db.query('UPDATE users SET email_verified_at=now() WHERE id=$1', [me.id]);
    await stack.db.query('DELETE FROM mail_outbox WHERE user_id=$1', [me.id]);
    await stack.db.query('DELETE FROM mail_log WHERE user_id=$1', [me.id]);
    return { client, name, email, id: me.id as string };
  }
  const forgot = (account: string) => new Client(stack.origin).call('forgot-password', { account });
  /** Waits for the work that forgot-password leaves for after its answer. */
  async function settled() {
    const marker = await player();
    await forgot(marker.name);
    await until(
      async () => (await outbox()).some((m) => m.user_id === marker.id),
      'the reset queue to drain',
    );
    await stack.db.query('DELETE FROM mail_outbox WHERE user_id=$1', [marker.id]);
  }
  async function resetToken(account: string) {
    const before = new Set((await outbox()).map((m) => m.id));
    assert.equal((await forgot(account)).status, 200);
    const mail = await until(
      async () => (await outbox()).find((m) => !before.has(m.id)),
      'a reset mail',
    );
    return linkIn(mail.body, 'reset');
  }
  const reset = (token: string, password: string) =>
    new Client(stack.origin).call('reset-password', { token, password });
  const login = (name: string, password: string) =>
    new Client(stack.origin).call('login', { name, password });

  test('sign-up mails a link that confirms the address once', async () => {
    const client = new Client(stack.origin);
    const body = await client.registration('Marlow Finch', PASSWORD);
    assert.equal((await client.call('register', { ...body, email: 'not an email' })).status, 400);
    assert.equal(
      (await client.call('register', { ...body, email: 'Marlow@Inbox.test' })).status,
      200,
    );
    secrets.add('Marlow@Inbox.test');
    let { me } = (await client.call('pond')).data;
    assert.deepEqual([me.email, me.email_verified], ['Marlow@Inbox.test', false]);

    await stack.worker(smtp.env);
    const [mail] = smtp.received;
    assert.deepEqual(
      [mail.user, mail.from, mail.to],
      [smtp.account, smtp.account, 'Marlow@inbox.test'],
    );
    assert.match(mail.raw, /^From: "?Big Trout"? <trout@mail\.test>\r$/m);
    assert.match(mail.raw, /^Content-Type: text\/plain/m);
    assert.match(mail.text, /^Hi Marlow Finch,\n/);
    assert.deepEqual(await outbox(), []);
    assert.ok((await status()).last_success_at);

    const token = linkIn(mail.text, 'verify');
    const anywhere = new Client(stack.origin);
    assert.equal((await anywhere.call('verify-email', { token })).status, 200);
    assert.equal((await anywhere.call('verify-email', { token })).status, 400);
    assert.equal((await anywhere.call('verify-email', { token: 'f'.repeat(64) })).status, 400);
    ({ me } = (await client.call('pond')).data);
    assert.equal(me.email_verified, true);
  });

  test('forgot-password answers the same for every name and address', async () => {
    const known = await player(),
      unconfirmed = await player({ confirmed: false });
    const answers = [];
    for (const account of [
      known.name,
      known.email.toUpperCase(),
      unconfirmed.name,
      unconfirmed.email,
      'Nobody Here',
      'nobody@inbox.test',
      '!!',
    ])
      answers.push(await forgot(account));
    for (const answer of answers) {
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.data, answers[0].data);
    }
    await settled();
    // Only the confirmed address got links: one by name, one by address.
    assert.deepEqual(
      (await outbox()).map((m) => [m.recipient, m.kind]),
      [
        [known.email, 'reset'],
        [known.email, 'reset'],
      ],
    );
  });

  test('forgot-password never waits for the account it is about', async () => {
    const { name, id } = await player();
    const lock = await stack.db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', [id]);
      const answer = await Promise.race([
        forgot(name),
        new Promise<null>((done) => setTimeout(done, 3000, null)),
      ]);
      assert.equal(answer?.status, 200);
      assert.deepEqual(await outbox(), []);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    await until(async () => (await outbox()).length === 1, 'the queued mail');
  });

  test('a link works once, ends every session and kills the other links', async () => {
    const { client, name, email } = await player();
    const first = await resetToken(name),
      second = await resetToken(email);
    assert.notEqual(first, second);
    const stored = JSON.stringify((await stack.db.query('SELECT * FROM password_resets')).rows);
    assert.ok(stored.includes(hashToken(first)) && !stored.includes(first));

    assert.equal((await reset(second, 'short')).status, 400);
    assert.equal((await reset(second, 'second-password')).status, 200);
    assert.equal((await reset(second, 'third-password')).status, 400);
    assert.equal((await reset(first, 'third-password')).status, 400);
    assert.equal((await client.call('pond')).data.me, null);
    assert.equal((await login(name, PASSWORD)).status, 401);
    assert.equal((await login(name, 'second-password')).status, 200);

    // The unsent reset links are gone; what is left tells the player.
    assert.deepEqual(
      (await outbox()).map((m) => m.kind),
      ['notice'],
    );
    await stack.worker(smtp.env);
    assert.match(smtp.received[0].text, /Your password was just changed/);
    assert.doesNotMatch(smtp.received[0].text, /#reset/);
  });

  test('a reset also kills a confirmation link that is still open', async () => {
    const { client, name } = await player({ confirmed: false });
    assert.equal((await client.call('account/email/check', {})).status, 200);
    const check = linkIn((await outbox())[0].body, 'verify');
    const token = randomBytes(32).toString('hex');
    await stack.db.query(
      "INSERT INTO password_resets SELECT $1,id,now()+interval '1 hour',NULL FROM users WHERE name=$2",
      [hashToken(token), name],
    );
    assert.equal((await reset(token, 'second-password')).status, 200);
    assert.deepEqual(await outbox(), []);
    assert.equal(
      (await new Client(stack.origin).call('verify-email', { token: check })).status,
      400,
    );
  });

  test('a confirmation mail that waited for a reset is not sent', async () => {
    const { client, id } = await player({ confirmed: false });
    const resetting = await stack.db.connect();
    try {
      await resetting.query('BEGIN');
      await resetting.query('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', [id]);
      const asked = client.call('account/email/check', {});
      await until(
        async () => (await stack.db.query('SELECT 1 FROM pg_locks WHERE NOT granted')).rowCount,
        'the request to wait',
      );
      await resetting.query('DELETE FROM sessions WHERE user_id=$1', [id]);
      await resetting.query('COMMIT');
      assert.equal((await asked).status, 401);
      assert.deepEqual(await outbox(), []);
    } finally {
      resetting.release();
    }
  });

  test('two requests cannot both use one link', async () => {
    const { name } = await player();
    const token = await resetToken(name);
    const results = await Promise.all([reset(token, 'password-one'), reset(token, 'password-two')]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  });

  test('links last 30 minutes and expired mail is dropped unsent', async () => {
    const { name } = await player();
    const token = await resetToken(name);
    const { minutes } = (
      await stack.db.query(
        'SELECT extract(epoch FROM expires_at-now())/60 AS minutes FROM password_resets WHERE token_hash=$1',
        [hashToken(token)],
      )
    ).rows[0];
    assert.ok(minutes > 29 && minutes <= 30, minutes);
    await stack.db.query(
      "UPDATE password_resets SET expires_at=now()-interval '1 second'; UPDATE mail_outbox SET expires_at=now()-interval '1 second'",
    );
    assert.equal((await reset(token, 'late-password')).status, 400);
    await stack.worker(smtp.env);
    assert.deepEqual([await outbox(), smtp.received.length], [[], 0]);
  });

  test('an account gets at most three mails an hour; the notice waits its turn', async () => {
    const { client, name } = await player();
    for (let i = 0; i < 5; i++) assert.equal((await forgot(name)).status, 200);
    await settled();
    const queued = await outbox();
    assert.equal(queued.length, 3);
    assert.equal((await reset(linkIn(queued[0].body, 'reset'), 'new-password')).status, 200);
    const [notice, ...rest] = await outbox();
    assert.deepEqual([notice.kind, rest.length], ['notice', 0]);
    assert.ok(notice.next_attempt_at.getTime() > Date.now() + 50 * 60000);
    await stack.worker(smtp.env);
    assert.equal(smtp.received.length, 0);
    assert.equal((await client.call('account/email/check', {})).status, 401);
  });

  test('everyone together gets at most a hundred mails an hour', async () => {
    const { name } = await player();
    const token = await resetToken(name);
    await stack.db.query('DELETE FROM mail_outbox');
    await stack.db.query(
      'INSERT INTO mail_log(user_id) SELECT id FROM users CROSS JOIN generate_series(1,100) LIMIT 100',
    );
    assert.equal((await forgot(name)).status, 200);
    await new Promise((done) => setTimeout(done, 500));
    assert.deepEqual(await outbox(), []);
    // The notice about a changed password is not dropped, but waits as well.
    assert.equal((await reset(token, 'new-password')).status, 200);
    const [notice] = await outbox();
    assert.equal(notice.kind, 'notice');
    assert.ok(notice.next_attempt_at.getTime() > Date.now() + 50 * 60000);
  });

  test('changing the address needs the password and a fresh confirmation', async () => {
    const { client, name, id } = await player(),
      other = await player();
    const change = (email: string, password = PASSWORD) =>
      client.call('account/email', { email, password });
    const link = await resetToken(name);
    assert.equal((await change('new@inbox.test', 'wrong')).status, 400);
    assert.equal((await change('nonsense')).status, 400);
    assert.deepEqual((await change('new@inbox.test')).data, { sent: true });
    secrets.add('new@inbox.test');
    // The old address must not be able to take the account back.
    assert.equal((await reset(link, 'stolen-password')).status, 400);
    const { me } = (await client.call('pond')).data;
    assert.deepEqual([me.email, me.email_verified], ['new@inbox.test', false]);
    const stale = linkIn((await outbox())[0].body, 'verify');
    assert.equal((await client.call('account/email/check', {})).status, 200);
    assert.equal((await client.call('account/email/check', {})).status, 429);

    // An address someone else confirmed is only refused to whoever can read its mail.
    await stack.db.query('DELETE FROM mail_log');
    assert.deepEqual((await change(other.email.toUpperCase())).data, { sent: true });
    secrets.add(other.email.toUpperCase());
    assert.equal((await client.call('verify-email', { token: stale })).status, 400);
    const taken = linkIn((await outbox())[0].body, 'verify');
    assert.equal((await client.call('verify-email', { token: taken })).status, 409);

    assert.deepEqual((await change('')).data, { sent: false });
    const { rows } = await stack.db.query('SELECT email FROM users WHERE id=$1', [id]);
    assert.equal(rows[0].email, null);
  });

  test('addresses are shown to their owner only', async () => {
    const { client, id, email } = await player();
    assert.equal((await client.call('pond')).data.me.email, email);
    const stranger = new Client(stack.origin),
      other = (await player()).client;
    for (const reader of [stranger, other])
      for (const path of [
        'pond',
        'public-board',
        `public-profiles/${id}`,
        `public-profiles/${id}/history`,
        'config',
      ])
        assert.ok(!JSON.stringify((await reader.call(path)).data).includes(email), path);
    for (const path of ['account/email', 'account/email/check'])
      assert.equal((await stranger.call(path, { email: '', password: '' })).status, 401);
    assert.equal(
      (await client.call('forgot-password', { account: email }, { Origin: 'https://evil.invalid' }))
        .status,
      403,
    );
  });

  test('a refused sign-in stops all mail until a restart, and is logged once', async () => {
    const { name } = await player();
    await resetToken(name);
    await resetToken(name);
    const worker = stack.startWorker(smtp.refusedEnv);
    try {
      await until(async () => (await status()).stopped, 'mail to stop');
      await stack.db.query('UPDATE mail_outbox SET next_attempt_at=now()');
      await new Promise((done) => setTimeout(done, 6000)); // Longer than one mail cycle.
      assert.equal(smtp.state.signIns, 1);
      assert.equal(worker.output().match(/Mail stopped/g)?.length, 1);
      assert.doesNotMatch(worker.output(), /wrong-mail-password|@|#reset/);
    } finally {
      await worker.stop();
    }
    assert.equal((await status()).last_error, 'sign-in refused');
    assert.match((await forgot(name)).data.error, /not working/);
    assert.equal((await outbox()).length, 2);

    await stack.worker(smtp.env);
    assert.deepEqual([(await status()).stopped, smtp.received.length], [false, 2]);
  });

  test('a crash loop cannot keep trying a refused password', async () => {
    const { name } = await player();
    await resetToken(name);
    for (let i = 0; i < 7; i++) {
      await stack.db.query('UPDATE mail_outbox SET next_attempt_at=now()');
      await stack.worker(smtp.refusedEnv);
    }
    assert.equal(smtp.state.signIns, 5);

    // A corrected worker started within the hour picks up by itself once it is over.
    await stack.db.query('UPDATE mail_outbox SET next_attempt_at=now()');
    const worker = stack.startWorker(smtp.env);
    try {
      await until(() => worker.output().includes('Mail waits for an hour'), 'the pause');
      assert.equal(smtp.received.length, 0);
      await stack.db.query("UPDATE mail_status SET auth_failed_at=now()-interval '61 minutes'");
      await until(() => smtp.received.length === 1, 'mail to resume');
      assert.equal((await status()).stopped, false);
    } finally {
      await worker.stop();
    }
  });

  test('temporary errors are retried, permanent ones are not', async () => {
    const { name } = await player();
    await resetToken(name);
    smtp.state.recipientReply = '451 4.3.0 Try later, %s';
    const { stderr } = await stack.worker(smtp.env);
    assert.match(stderr, /Mail not sent: temporary server problem/);
    assert.doesNotMatch(stderr, /inbox\.test/);
    const [waiting] = await outbox();
    assert.equal(waiting.attempts, 1);
    assert.ok(waiting.next_attempt_at.getTime() > Date.now() + 15000);
    await stack.worker(smtp.env);
    assert.equal(smtp.state.signIns, 1);

    await stack.db.query('UPDATE mail_outbox SET next_attempt_at=now()');
    smtp.state.recipientReply = '550 5.1.1 No such user %s';
    await stack.worker(smtp.env);
    assert.deepEqual(await outbox(), []);
    assert.equal((await status()).last_error, 'refused by server');

    await resetToken(name);
    await stack.db.query('UPDATE mail_outbox SET attempts=4');
    smtp.state.recipientReply = '451 4.3.0 Try later';
    await stack.worker(smtp.env);
    assert.deepEqual(await outbox(), []);
  });

  test('an untrusted certificate or an unreachable server sends nothing', async () => {
    const { name } = await player();
    await resetToken(name);
    await stack.worker({ ...smtp.env, NODE_EXTRA_CA_CERTS: '' });
    assert.deepEqual([smtp.state.signIns, (await outbox()).length], [0, 1]);
    assert.equal((await status()).last_error, 'no secure connection');
    await stack.db.query('UPDATE mail_outbox SET next_attempt_at=now()');
    await stack.worker({ ...smtp.env, SMTP_URL: 'smtps://a:b@localhost:1' });
    assert.deepEqual([(await status()).last_error, (await outbox()).length], ['cannot connect', 1]);
  });

  test('mail still goes out after the competition has ended', async () => {
    const { name } = await player();
    await resetToken(name);
    const worker = stack.startWorker({
      ...smtp.env,
      COMPETITION_END: new Date(Date.now() - 1000).toISOString(),
    });
    try {
      await until(() => smtp.received.length === 1, 'the first mail');
      await resetToken(name);
      await until(() => smtp.received.length === 2, 'the next cycle');
    } finally {
      await worker.stop();
    }
    assert.equal(worker.output(), '');
  });

  test('the restricted roles cannot read live links or accounts', async () => {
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
    await denied('trout_api', 'SELECT body FROM mail_outbox');
    await denied('trout_api', 'SELECT recipient FROM mail_outbox');
    await denied('trout_api', 'UPDATE mail_outbox SET recipient=$$x$$');
    await denied('trout_api', 'UPDATE mail_status SET stopped=false');
    await denied('trout_api', 'DELETE FROM mail_log');
    await denied('trout_worker', 'SELECT email FROM users');
    await denied('trout_worker', 'SELECT token_hash FROM password_resets');
    await denied('trout_worker', 'SELECT email FROM email_checks');
    await denied('trout_worker', 'INSERT INTO mail_outbox DEFAULT VALUES');
  });

  test('no address, link or mail password ever reached a log', () => {
    const logs = stack.logs();
    assert.match(logs, /forgot-password/);
    assert.ok(secrets.size > 20);
    for (const secret of [...secrets, smtp.password, PASSWORD]) assert.ok(!logs.includes(secret));
  });
});

describe('without a mail account', { skip }, () => {
  let stack: Stack;
  before(async () => (stack = await startStack()));
  after(() => stack?.stop());

  test('visitors are sent to the admin and sign-up still works', async () => {
    const client = new Client(stack.origin);
    assert.equal((await client.call('config')).data.mail, false);
    const answer = await client.call('forgot-password', { account: 'Odessa Quill' });
    assert.equal(answer.status, 503);
    assert.match(answer.data.error, /Ask your competition admin/);
    await client.register('Odessa Quill');
    await stack.worker();
    assert.equal((await stack.db.query('SELECT 1 FROM mail_outbox')).rowCount, 0);

    // Left over from before mail was switched off.
    await stack.db.query(
      "INSERT INTO mail_outbox(id,user_id,kind,recipient,subject,body,expires_at) SELECT gen_random_uuid(),id,'reset','quill@inbox.test','Old','Old',now()-interval '1 minute' FROM users",
    );
    await stack.worker();
    assert.equal((await stack.db.query('SELECT 1 FROM mail_outbox')).rowCount, 0);
  });
});
