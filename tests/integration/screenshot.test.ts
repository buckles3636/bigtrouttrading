import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';
import { reserveScreenshotAttempt } from '../../server/routes/screenshot.ts';
import { Client, skip, startStack, type Stack } from './stack.ts';

function tinyJpegBase64() {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x00, 0x01, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff,
    0xd9,
  ]).toString('base64');
}

describe('screenshot entry integration', { skip }, () => {
  let stack: Stack;
  let fakeOpenAI: ReturnType<typeof createServer>;
  let fakeKalshi: ReturnType<typeof createServer>;
  let openaiDelayMs = 0;
  let openaiCalls = 0;
  let customExtractResponse: any = null;
  let player: Client;
  let playerId: string;
  const SECRET_KEY = 'sk-test-never-leak-99999';

  before(async () => {
    fakeOpenAI = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        openaiCalls++;
        if (openaiDelayMs > 0) await new Promise((r) => setTimeout(r, openaiDelayMs));
        res.setHeader('Content-Type', 'application/json');
        const payload = body.includes('pick_kalshi_contracts')
          ? { picks: [] }
          : (customExtractResponse ?? {
              trades: [
                {
                  app: 'DraftKings',
                  action: 'buy',
                  type: 'sports_bet',
                  symbol: null,
                  exactWording: 'Jaguars -6.5',
                  teamsOrPlayer: ['Washington Commanders', 'Jacksonville Jaguars'],
                  pickedTeamOrPlayer: 'Jacksonville Jaguars',
                  league: 'NFL',
                  market: 'spread',
                  stat: null,
                  period: 'full_game',
                  line: -6.5,
                  overUnder: null,
                  side: null,
                  eventDate: '2027-01-02',
                  optionExpiry: null,
                  optionStrike: null,
                  optionType: null,
                  stake: 50,
                  odds: -110,
                  payout: 95.45,
                  toWin: null,
                  quantity: null,
                  price: null,
                  fee: 0,
                  time: '2027-01-01T12:00:00Z',
                  status: 'open',
                  bonusBet: false,
                  legs: [],
                },
              ],
              warnings: [],
            });
        res.end(
          JSON.stringify({
            status: 'completed',
            usage: { input_tokens: 500, output_tokens: 150 },
            output: [
              {
                type: 'message',
                content: [{ type: 'output_text', text: JSON.stringify(payload) }],
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((done) => fakeOpenAI.listen(0, '127.0.0.1', done));
    const openaiPort = (fakeOpenAI.address() as { port: number }).port;

    fakeKalshi = createServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');
      if (
        url.pathname.endsWith('/events') &&
        url.searchParams.get('series_ticker') === 'KXNFLGAME'
      ) {
        res.end(
          JSON.stringify({
            events: [
              {
                event_ticker: 'KXNFLGAME-27JAN02WASJAC',
                title: 'Washington vs Jacksonville',
                sub_title: 'WAS vs JAC',
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname.includes('/events/KXNFLSPREAD-27JAN02WASJAC')) {
        res.end(
          JSON.stringify({
            event: { title: 'Washington vs Jacksonville: Spread', series_ticker: 'KXNFLSPREAD' },
            markets: [
              {
                ticker: 'KXNFLSPREAD-27JAN02WASJAC-JAC7',
                event_ticker: 'KXNFLSPREAD-27JAN02WASJAC',
                title: 'Jacksonville wins by over 7.5 points',
                yes_sub_title: 'Jacksonville wins by over 7.5 points',
                status: 'active',
                result: '',
                floor_strike: 7.5,
                strike_type: 'greater',
                custom_strike: { team: 'JAC' },
                yes_bid_dollars: '0.4900',
                yes_ask_dollars: '0.5100',
                no_bid_dollars: '0.4900',
                no_ask_dollars: '0.5100',
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((done) => fakeKalshi.listen(0, '127.0.0.1', done));
    const kalshiPort = (fakeKalshi.address() as { port: number }).port;

    stack = await startStack({
      OPENAI_API_KEY: SECRET_KEY,
      OPENAI_API_URL: `http://127.0.0.1:${openaiPort}/v1/responses`,
      KALSHI_API_URL: `http://127.0.0.1:${kalshiPort}/trade-api/v2`,
      KALSHI_SEARCH_URL: 'off',
    });
    player = new Client(stack.origin);
    playerId = await player.register('Odessa Quill');
  });

  after(async () => {
    await stack?.stop();
    fakeOpenAI?.close();
    fakeKalshi?.close();
  });

  test('signed-out upload is refused with 401 before the body is read', async () => {
    const port = Number(new URL(stack.origin).port);
    // Send headers declaring a 50 MB body and NEVER send the body bytes: server must reject 401 immediately!
    const statusLine = await new Promise<string>((resolve, reject) => {
      const sock = createConnection(port, '127.0.0.1', () => {
        sock.write(
          `POST /api/screenshot-trades/read HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${port}\r\n` +
            `Origin: ${stack.origin}\r\n` +
            `Content-Type: application/json\r\n` +
            `Content-Length: 50000000\r\n` +
            `Connection: close\r\n\r\n`,
        );
      });
      let received = '';
      sock.setTimeout(3000, () => {
        sock.destroy();
        reject(new Error('Timed out waiting for before-body 401 response'));
      });
      sock.on('data', (chunk) => {
        received += chunk.toString('utf8');
        if (received.includes('\r\n')) {
          sock.destroy();
          resolve(received.split('\r\n')[0]);
        }
      });
      sock.on('error', (err) => {
        if (received.includes('\r\n')) resolve(received.split('\r\n')[0]);
        else reject(err);
      });
    });
    assert.match(statusLine, /^HTTP\/1\.1 401 /);
  });

  test('reads screenshot, matches closest Kalshi contract, posts to tape, enforces concurrency, never leaks key', async () => {
    const st = await player.call('screenshot-trades/status');
    assert.equal(st.status, 200);
    assert.equal(st.data.enabled, true);
    assert.equal(st.data.dailyLimit, 20);
    assert.equal(st.data.remaining, 20);

    const read = await player.call('screenshot-trades/read', { images: [tinyJpegBase64()] });
    assert.equal(read.status, 200);
    assert.equal(read.data.trades.length, 1);
    const card = read.data.trades[0];
    assert.equal(card.matchQuality, 'closest');
    assert.equal(card.instrument.providerId, 'KXNFLSPREAD-27JAN02WASJAC-JAC7');
    assert.equal(card.quantity, '95.45');
    assert.equal(card.bet, 'Jaguars -6.5');
    assert.equal(read.data.quota.used, 1);
    assert.doesNotMatch(JSON.stringify(read.data), new RegExp(SECRET_KEY));

    // Post the reviewed trade through the normal /api/events route
    const post = await player.call('events', {
      requestId: randomUUID(),
      data: {
        type: 'trade',
        instrument: card.instrument,
        quantity: card.quantity,
        price: card.price,
        fee: card.fee,
        platform: card.platform,
        bet: card.bet,
        executedAt: new Date(Date.now() - 30_000).toISOString(),
        note: '',
      },
    });
    assert.equal(post.status, 200);

    // Concurrency limit: 3rd simultaneous read while 2 are in flight gets 429
    openaiDelayMs = 400;
    try {
      const [r1, r2, r3] = await Promise.all([
        player.call('screenshot-trades/read', { images: [tinyJpegBase64()] }),
        player.call('screenshot-trades/read', { images: [tinyJpegBase64()] }),
        player.call('screenshot-trades/read', { images: [tinyJpegBase64()] }),
      ]);
      const statuses = [r1.status, r2.status, r3.status].sort();
      assert.deepEqual(statuses, [200, 200, 429]);
    } finally {
      openaiDelayMs = 0;
    }

    assert.doesNotMatch(stack.logs(), new RegExp(SECRET_KEY));
  });

  test('daily quota is strictly enforced under parallel requests and old rows are pruned by worker', async () => {
    const quotaUser = new Client(stack.origin);
    const quotaUserId = await quotaUser.register('Marlow Finch');

    // Fire 25 parallel quota reservations -> strictly 20 succeed, 5 rejected with 429!
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () => reserveScreenshotAttempt(quotaUserId, stack.db)),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const rejected = results.filter((r) => r.status === 'rejected').length;
    assert.equal(ok, 20);
    assert.equal(rejected, 5);

    // Insert a 40-day-old usage row and confirm the worker prunes it
    await stack.db.query(
      "INSERT INTO screenshot_usage(day, user_id, attempts) VALUES((now() AT TIME ZONE 'UTC')::date - 40, $1, 3)",
      [playerId],
    );
    await stack.worker();
    const oldRows = await stack.db.query(
      "SELECT 1 FROM screenshot_usage WHERE day < (now() AT TIME ZONE 'UTC')::date - 35",
    );
    assert.equal(oldRows.rowCount, 0);
  });

  test('interrupted reads release concurrency slots, 4x3MB uploads succeed, and 20-leg parlay caps AI calls', async () => {
    const cookie = [...player.cookies].map(([k, v]) => `${k}=${v}`).join('; ');

    // D15a: Two reads aborted mid-AI-call must release both slots cleanly.
    openaiDelayMs = 800;
    try {
      const aborts = [new AbortController(), new AbortController()];
      const reqs = aborts.map((ac) =>
        fetch(`${stack.origin}/api/screenshot-trades/read`, {
          method: 'POST',
          signal: ac.signal,
          headers: { Origin: stack.origin, 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ images: [tinyJpegBase64()] }),
        }).catch(() => null),
      );
      await new Promise((r) => setTimeout(r, 150));
      aborts.forEach((ac) => ac.abort());
      await Promise.all(reqs);
    } finally {
      openaiDelayMs = 0;
    }

    // D15b + Blocking 6: Aborted sockets during onRequest (0ms, 2ms, 8ms) & mid-upload must NEVER leak slots!
    const u = new URL(stack.origin);
    for (const delay of [0, 2, 8, 50]) {
      for (let i = 0; i < 3; i++) {
        await new Promise<void>((resolve) => {
          const sock = createConnection({ host: u.hostname, port: Number(u.port) }, () => {
            sock.write(
              `POST /api/screenshot-trades/read HTTP/1.1\r\n` +
                `Host: ${u.host}\r\n` +
                `Origin: ${stack.origin}\r\n` +
                `Cookie: ${cookie}\r\n` +
                `Content-Type: application/json\r\n` +
                `Content-Length: 5000000\r\n\r\n` +
                (delay > 10 ? `{"images":["partial` : ''),
            );
            setTimeout(() => {
              sock.destroy();
              resolve();
            }, delay);
          });
          sock.on('error', () => resolve());
        });
      }
    }
    await new Promise((r) => setTimeout(r, 250));

    // Both concurrency slots MUST still be free -> a second player's 2 simultaneous reads both succeed with 200!
    const player2 = new Client(stack.origin);
    await player2.register('Sora Wren');
    const [after1, after2] = await Promise.all([
      player2.call('screenshot-trades/read', { images: [tinyJpegBase64()] }),
      player2.call('screenshot-trades/read', { images: [tinyJpegBase64()] }),
    ]);
    assert.deepEqual([after1.status, after2.status], [200, 200]);

    // D17: 4 x ~2.9 MB valid PNG images (just under 12 MB raw = ~16 MB base64 + JSON framing) must return 200, not 413!
    const bigPng = Buffer.alloc(2_900_000, 7);
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bigPng);
    bigPng.writeUInt32BE(1000, 16);
    bigPng.writeUInt32BE(2000, 20);
    bigPng.write('IDAT', 37, 'ascii');
    const b64 = bigPng.toString('base64');
    const bigRes = await player2.call('screenshot-trades/read', { images: [b64, b64, b64, b64] });
    assert.equal(bigRes.status, 200);

    // D16: 20-leg parlay with undecided legs makes at most 3 paid OpenAI calls (1 extract + <= 2 batched picks).
    openaiCalls = 0;
    const undecidedLeg = {
      exactWording: 'Fed rate decision',
      teamsOrPlayer: [],
      pickedTeamOrPlayer: null,
      league: null,
      market: 'economics',
      stat: null,
      period: null,
      line: null,
      overUnder: null,
      side: null,
      eventDate: null,
      symbol: null,
    };
    customExtractResponse = {
      warnings: [],
      trades: [
        {
          app: 'DraftKings',
          action: 'buy',
          type: 'parlay',
          symbol: null,
          exactWording: '20-leg parlay',
          teamsOrPlayer: [],
          pickedTeamOrPlayer: null,
          league: null,
          market: null,
          stat: null,
          period: null,
          line: null,
          overUnder: null,
          side: null,
          eventDate: null,
          optionExpiry: null,
          optionStrike: null,
          optionType: null,
          stake: 10,
          odds: 900,
          payout: 100,
          toWin: null,
          quantity: null,
          price: null,
          fee: 0,
          time: '2027-01-01T12:00:00Z',
          status: 'open',
          bonusBet: false,
          legs: Array(20).fill(undecidedLeg),
        },
      ],
    };
    try {
      const p20 = await player2.call('screenshot-trades/read', { images: [tinyJpegBase64()] });
      assert.equal(p20.status, 200);
      assert.ok(openaiCalls <= 3, `Expected <= 3 paid AI calls, got ${openaiCalls}`);
    } finally {
      customExtractResponse = null;
    }
  });

  test('a slow upload gets a minute, any other slow body still only 15 seconds', async () => {
    const cookie = [...player.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const { hostname, port, host } = new URL(stack.origin);
    const slowPost = async (path: string) => {
      const body = JSON.stringify({ images: [tinyJpegBase64()] });
      const started = Date.now();
      let answer = '';
      const sock = createConnection({ host: hostname, port: Number(port) });
      const closed = new Promise<void>((done) => sock.on('close', () => done()));
      sock.on('error', () => {});
      sock.on('data', (chunk) => (answer += chunk));
      sock.write(
        `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${stack.origin}\r\n` +
          `Cookie: ${cookie}\r\nContent-Type: application/json\r\n` +
          `Content-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
      );
      for (let i = 0; i < body.length - 1 && !sock.destroyed; i++) {
        sock.write(body[i]);
        if (i < 6) await wait(3_000);
      }
      sock.write(body.at(-1)!);
      await closed;
      return { status: answer.split(' ')[1], seconds: (Date.now() - started) / 1000 };
    };
    const [upload, other] = await Promise.all([
      slowPost('/api/screenshot-trades/read'),
      slowPost('/api/events'),
    ]);
    assert.equal(upload.status, '200');
    assert.ok(upload.seconds > 17);
    assert.equal(other.status, undefined);
  });
});
