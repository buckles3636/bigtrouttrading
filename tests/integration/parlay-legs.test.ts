import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, test } from 'node:test';
import Decimal from 'decimal.js';
import { buildLegInstrument } from '../../shared/instruments.ts';
import { betToContracts } from '../../shared/trade-entry.ts';
import { Client, skip, startStack, type Stack } from './stack.ts';

describe('parlay and whole-number-line integration', { skip }, () => {
  let stack: Stack;
  let kalshiServer: ReturnType<typeof createServer>;
  let kalshiUrl: string;
  let player: Client;
  let playerId: string;

  const markets: Record<string, any> = {
    'SP-JAC3': {
      ticker: 'SP-JAC3',
      event_ticker: 'SP-EV',
      title: 'Jaguars win by over 3.5 points',
      status: 'active',
      result: '',
      floor_strike: 3.5,
      custom_strike: { team: 'JAC' },
      yes_bid_dollars: '0.4000',
      yes_ask_dollars: '0.4200',
      no_bid_dollars: '0.5800',
      no_ask_dollars: '0.6000',
      expected_expiration_time: new Date(Date.now() + 86_400_000).toISOString(),
    },
    'SP-JAC2': {
      ticker: 'SP-JAC2',
      event_ticker: 'SP-EV',
      title: 'Jaguars win by over 2.5 points',
      status: 'active',
      result: '',
      floor_strike: 2.5,
      custom_strike: { team: 'JAC' },
      yes_bid_dollars: '0.5500',
      yes_ask_dollars: '0.5700',
      no_bid_dollars: '0.4300',
      no_ask_dollars: '0.4500',
      expected_expiration_time: new Date(Date.now() + 86_400_000).toISOString(),
    },
    'TOT-44': {
      ticker: 'TOT-44',
      event_ticker: 'TOT-EV',
      title: 'Over 44.5 points',
      status: 'active',
      result: '',
      floor_strike: 44.5,
      yes_bid_dollars: '0.5000',
      yes_ask_dollars: '0.5200',
      no_bid_dollars: '0.4800',
      no_ask_dollars: '0.5000',
      expected_expiration_time: new Date(Date.now() + 86_400_000).toISOString(),
    },
    'DONE-MKT': {
      ticker: 'DONE-MKT',
      event_ticker: 'DONE-EV',
      title: 'Already settled game',
      status: 'finalized',
      result: 'yes',
    },
  };

  before(async () => {
    kalshiServer = createServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      const kind = parts.at(-2);
      const id = decodeURIComponent(parts.at(-1) || '');
      res.setHeader('Content-Type', 'application/json');
      if (kind === 'markets' && markets[id]) {
        res.end(JSON.stringify({ market: markets[id] }));
        return;
      }
      if (kind === 'events') {
        res.end(JSON.stringify({ event: { title: id, mutually_exclusive: false } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((done) => kalshiServer.listen(0, '127.0.0.1', done));
    const port = (kalshiServer.address() as { port: number }).port;
    kalshiUrl = `http://127.0.0.1:${port}/trade-api/v2`;
    stack = await startStack({ KALSHI_API_URL: kalshiUrl });
    player = new Client(stack.origin);
    playerId = await player.register('Odessa Quill');
  });

  after(async () => {
    await stack?.stop();
    kalshiServer?.close();
  });

  test('publishes, prices, settles a whole-number-line tie and rejects decided legs', async () => {
    const decidedParlay = buildLegInstrument({
      legs: [
        { ticker: 'DONE-MKT', outcome: 'yes', bet: 'Finished game' },
        { ticker: 'TOT-44', outcome: 'no', bet: 'Under 44.5' },
      ],
    });
    const bad = await player.call('events', {
      requestId: randomUUID(),
      data: {
        type: 'trade',
        instrument: decidedParlay,
        quantity: '100',
        price: '0.25',
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date(Date.now() - 60_000).toISOString(),
        note: '',
      },
    });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /already closed or decided/);

    // Buy Jaguars -3: $50 at -110 -> 95.45 contracts
    const sized = betToContracts({ stake: '50', odds: '-110' });
    const wholeLine = buildLegInstrument({
      legs: [
        {
          ticker: 'SP-JAC3',
          outcome: 'yes',
          bet: 'Jaguars -3',
          tie: { ticker: 'SP-JAC2', outcome: 'yes' },
        },
      ],
      stakeBack: sized.price,
    });
    const ok = await player.call('events', {
      requestId: randomUUID(),
      data: {
        type: 'trade',
        instrument: wholeLine,
        quantity: sized.quantity,
        price: sized.price,
        fee: '0',
        platform: 'DraftKings',
        bet: 'Jaguars -3',
        executedAt: new Date(Date.now() - 60_000).toISOString(),
        note: '',
      },
    });
    assert.equal(ok.status, 200);

    // Worker prices the open whole-number line
    await stack.worker({ KALSHI_API_URL: kalshiUrl });
    const open = (await player.call('pond')).data.portfolios.find((p: any) => p.id === playerId);
    assert.equal(open.holdings.length, 1);
    assert.equal(open.holdings[0].quote.price, '0.4786');

    // Game lands on exact 3: main loses, tie wins -> stake returned!
    markets['SP-JAC3'].status = 'finalized';
    markets['SP-JAC3'].result = 'no';
    markets['SP-JAC2'].status = 'finalized';
    markets['SP-JAC2'].result = 'yes';
    await stack.worker({ KALSHI_API_URL: kalshiUrl });
    await new Promise((r) => setTimeout(r, 5100)); // Wait out boardCache
    const settled = (await player.call('pond')).data.portfolios.find((p: any) => p.id === playerId);
    assert.equal(settled.holdings.length, 0);
    assert.equal(new Decimal(settled.cash).toFixed(2), '100.00');

    // Public profile exposes bet and legs
    const profile = (await player.call(`public-profiles/${playerId}`)).data;
    assert.equal(profile.trades[0].bet, 'Jaguars -3');
    assert.equal(profile.trades[0].instrument.legs.length, 1);
  });
});
