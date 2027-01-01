import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, test } from 'node:test';
import Decimal from 'decimal.js';
import { buildLegInstrument } from '../../server/ledger.ts';
import { betToContracts } from '../../shared/trade-entry.ts';
import { Client, skip, startStack, type Stack } from './stack.ts';

describe('parlay and whole-number-line integration', { skip }, () => {
  let stack: Stack;
  let kalshiServer: ReturnType<typeof createServer>;
  let kalshiUrl: string;
  let player: Client;
  let admin: Client;
  let playerId: string;

  const markets: Record<string, any> = {
    'SP-JAC3': {
      ticker: 'SP-JAC3',
      event_ticker: 'SP-EV',
      title: 'Jaguars win by over 3.5 points',
      status: 'active',
      result: '',
      strike_type: 'greater',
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
      strike_type: 'greater',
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
      strike_type: 'greater',
      floor_strike: 44.5,
      yes_bid_dollars: '0.5000',
      yes_ask_dollars: '0.5200',
      no_bid_dollars: '0.4800',
      no_ask_dollars: '0.5000',
      expected_expiration_time: new Date(Date.now() + 86_400_000).toISOString(),
    },
    'PAR-O3': {
      ticker: 'PAR-O3',
      event_ticker: 'PAR-EV',
      title: 'Bears win by over 3.5 points',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 3.5,
      custom_strike: { team: 'CHI' },
      yes_bid_dollars: '0.4000',
      yes_ask_dollars: '0.4200',
      no_bid_dollars: '0.5800',
      no_ask_dollars: '0.6000',
      expected_expiration_time: new Date(Date.now() + 86_400_000).toISOString(),
    },
    'PAR-O2': {
      ticker: 'PAR-O2',
      event_ticker: 'PAR-EV',
      title: 'Bears win by over 2.5 points',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 2.5,
      custom_strike: { team: 'CHI' },
      yes_bid_dollars: '0.5500',
      yes_ask_dollars: '0.5700',
      no_bid_dollars: '0.4300',
      no_ask_dollars: '0.4500',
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
    admin = new Client(stack.origin);
    await admin.register('Marlow Finch', 'admin-password-123');
    await stack.admin('promote', 'Marlow Finch');
  });

  after(async () => {
    await stack?.stop();
    kalshiServer?.close();
  });

  test('publishes, prices, avoids false rebuy on open tie, settles whole-line tie, blocks oversell/parallel sells', async () => {
    // Reject decided leg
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

    // Finding 1: $100 on Jaguars -3 (190.9 at 0.523834468308). Main determined NO while tie still active bid 0 -> NO false rebuy!
    const sized = betToContracts({ stake: '100', odds: '-110' });
    const wholeLineInput = {
      label: 'Jaguars -3',
      kind: 'prediction' as const,
      provider: 'kalshi' as const,
      legs: [
        {
          ticker: 'SP-JAC3',
          outcome: 'yes' as const,
          bet: 'Jaguars -3',
          tie: { ticker: 'SP-JAC2', outcome: 'yes' as const },
        },
      ],
      stakeBack: sized.price,
    };
    const ok = await player.call('events', {
      requestId: randomUUID(),
      data: {
        type: 'trade',
        instrument: wholeLineInput,
        quantity: sized.quantity,
        price: sized.price,
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date(Date.now() - 60_000).toISOString(),
        note: '',
      },
    });
    assert.equal(ok.status, 200);

    // Worker prices open whole-number line
    await stack.worker({ KALSHI_API_URL: kalshiUrl });
    const open = (await player.call('pond')).data.portfolios.find((p: any) => p.id === playerId);
    assert.equal(open.holdings.length, 1);
    assert.equal(
      open.holdings[0].quote.price,
      new Decimal('0.4').plus(new Decimal(sized.price).mul('0.15')).toDecimalPlaces(12).toFixed(),
    );

    // Main loses (determined) while tie is still active with bid 0.0000: worker MUST NOT write 0 or trigger rebuy!
    markets['SP-JAC3'].status = 'determined';
    markets['SP-JAC3'].result = 'no';
    markets['SP-JAC2'].yes_bid_dollars = '0.0000';
    await stack.worker({ KALSHI_API_URL: kalshiUrl });
    const mid = (await player.call('pond')).data.portfolios.find((p: any) => p.id === playerId);
    assert.equal(mid.rebuys, 0);

    // Next tick: both finalize as tie -> exact $100 stake returned, still 0 rebuys!
    markets['SP-JAC3'].status = 'finalized';
    markets['SP-JAC2'].status = 'finalized';
    markets['SP-JAC2'].result = 'yes';
    await stack.worker({ KALSHI_API_URL: kalshiUrl });
    await new Promise((r) => setTimeout(r, 5100));
    const settled = (await player.call('pond')).data.portfolios.find((p: any) => p.id === playerId);
    assert.equal(settled.holdings.length, 0);
    assert.equal(settled.rebuys, 0);
    assert.equal(new Decimal(settled.cash).toFixed(2), '100.00');
  });

  test('blocks oversell and parallel double-sell, and allows admin price edit and tied-parlay closing sale', async () => {
    // Buy a 2-leg parlay with one whole-number leg
    const parlay = buildLegInstrument({
      legs: [
        {
          ticker: 'PAR-O3',
          outcome: 'yes',
          bet: 'Bears -3',
          tie: { ticker: 'PAR-O2', outcome: 'yes' },
        },
        { ticker: 'TOT-44', outcome: 'no', bet: 'Under 44.5' },
      ],
    });
    const buyRes = await player.call('events', {
      requestId: randomUUID(),
      data: {
        type: 'trade',
        instrument: parlay,
        quantity: '100',
        price: '0.25',
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date(Date.now() - 60_000).toISOString(),
        note: '',
      },
    });
    assert.equal(buyRes.status, 200);

    // Finding 3: oversell (1000 when holding 100) is refused
    const oversell = await player.call('events', {
      requestId: randomUUID(),
      data: {
        type: 'trade',
        instrument: parlay,
        quantity: '-1000',
        price: '0.99',
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date(Date.now() - 30_000).toISOString(),
        note: '',
      },
    });
    assert.equal(oversell.status, 400);

    // Finding 3: two parallel sells of 60 each (total 120 > 100 held) -> exactly one succeeds, one fails!
    const sellPayload = () => ({
      requestId: randomUUID(),
      data: {
        type: 'trade',
        instrument: parlay,
        quantity: '-60',
        price: '0.3',
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date(Date.now() - 20_000).toISOString(),
        note: '',
      },
    });
    const [s1, s2] = await Promise.all([
      player.call('events', sellPayload()),
      player.call('events', sellPayload()),
    ]);
    assert.deepEqual([s1.status, s2.status].sort(), [200, 400]);

    // Finding 5: Leg 1 ties (PAR-O3 no, PAR-O2 yes), Leg 2 wins (TOT-44 no).
    // Admin settles the remaining 40 contracts with a closing sale even though contracts are finalized!
    markets['PAR-O3'].status = 'finalized';
    markets['PAR-O3'].result = 'no';
    markets['PAR-O2'].status = 'finalized';
    markets['PAR-O2'].result = 'yes';
    markets['TOT-44'].status = 'finalized';
    markets['TOT-44'].result = 'no';

    const closeChange = {
      action: 'create',
      userId: playerId,
      data: {
        type: 'trade',
        instrument: parlay,
        quantity: '-40',
        price: '0.52',
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date().toISOString(),
        note: 'Pushed leg 1 reduced payout',
      },
      reason: 'Settle tied parlay leg at sportsbook reduced payout',
    };
    const preview = await admin.call('admin/entries/preview', closeChange);
    assert.equal(preview.status, 200);
    const saved = await admin.call('admin/entries', {
      requestId: randomUUID(),
      version: preview.data.version,
      change: closeChange,
    });
    assert.equal(saved.status, 200);

    // Finding 4: Admin edits the earlier Jaguars -3 buy price from 0.523834468308 to 0.6 (contracts already finalized!)
    const entries = (await admin.call(`admin/entries?player=${playerId}`)).data.entries;
    const jacBuy = entries.find(
      (e: any) => e.data.type === 'trade' && e.data.instrument.legs?.length === 1,
    );
    assert.ok(jacBuy);
    const { id: _id, providerId: _pid, ...jacRest } = jacBuy.data.instrument;
    const editBad = {
      action: 'edit',
      entryId: jacBuy.id,
      data: { ...jacBuy.data, price: '0.6' }, // stale stakeBack must be rejected!
      reason: 'Fix entry price',
    };
    assert.equal((await admin.call('admin/entries/preview', editBad)).status, 400);

    const editGood = {
      action: 'edit',
      entryId: jacBuy.id,
      data: { ...jacBuy.data, price: '0.6', instrument: { ...jacRest, stakeBack: '0.6' } },
      reason: 'Fix entry price and stakeBack',
    };
    const editPreview = await admin.call('admin/entries/preview', editGood);
    assert.equal(editPreview.status, 200);
    const editSaved = await admin.call('admin/entries', {
      requestId: randomUUID(),
      version: editPreview.data.version,
      change: editGood,
    });
    assert.equal(editSaved.status, 200);

    // Round-2 blocking 1 & 2:
    // (a) Retried sale with the same requestId succeeds idempotently even after holding is 0;
    //     mismatched payload with the same requestId returns 409.
    // (b) Voiding or admin-deleting a buy that has a later sale is refused.
    // (c) Admin editing the price/stakeBack of a partly sold whole-line buy is refused.
    markets['RETRY-A'] = {
      ticker: 'RETRY-A',
      event_ticker: 'EV-R1',
      title: 'Team A wins',
      status: 'active',
      result: '',
      yes_bid_dollars: '0.5000',
      no_bid_dollars: '0.4900',
    };
    markets['RETRY-B'] = {
      ticker: 'RETRY-B',
      event_ticker: 'EV-R2',
      title: 'Team B wins',
      status: 'active',
      result: '',
      yes_bid_dollars: '0.5000',
      no_bid_dollars: '0.4900',
    };
    const retryParlay = buildLegInstrument({
      legs: [
        { ticker: 'RETRY-A', outcome: 'yes', bet: 'Team A ML' },
        { ticker: 'RETRY-B', outcome: 'yes', bet: 'Team B ML' },
      ],
    });
    const buyRetry = await player.call('events', {
      requestId: randomUUID(),
      data: {
        type: 'trade',
        instrument: retryParlay,
        quantity: '100',
        price: '0.25',
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date(Date.now() - 50_000).toISOString(),
        note: '',
      },
    });
    assert.equal(buyRetry.status, 200);

    const saleReqId = randomUUID();
    const saleBody = {
      requestId: saleReqId,
      data: {
        type: 'trade',
        instrument: retryParlay,
        quantity: '-100',
        price: '0.40',
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date(Date.now() - 40_000).toISOString(),
        note: '',
      },
    };
    const firstSale = await player.call('events', saleBody);
    assert.equal(firstSale.status, 200);
    // Exact retry of the same sale after holding dropped to 0 must return 200 with the same event ID!
    const retrySale = await player.call('events', saleBody);
    assert.equal(retrySale.status, 200);
    assert.equal(retrySale.data.id, firstSale.data.id);
    // Reusing the same requestId with different data must return 409!
    const conflictSale = await player.call('events', {
      ...saleBody,
      data: { ...saleBody.data, price: '0.50' },
    });
    assert.equal(conflictSale.status, 409);

    // Player cannot void the buy after selling it!
    const voidBuy = await player.call('void-trade', {
      id: buyRetry.data.id,
      reason: 'Trying to orphan the sale',
    });
    assert.equal(voidBuy.status, 409);

    // Admin cannot delete the buy after selling it either!
    const delBuyPreview = await admin.call('admin/entries/preview', {
      action: 'delete',
      entryId: buyRetry.data.id,
      reason: 'Remove buy with active sale',
    });
    assert.equal(delBuyPreview.status, 400);

    // Admin cannot edit price/stakeBack of a partly sold whole-line buy (would orphan the sale at old ID)!
    markets['PS-4'] = {
      ticker: 'PS-4',
      event_ticker: 'EV-PS',
      title: 'Team wins by over 3.5',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 3.5,
      custom_strike: { team: 'PS' },
      yes_bid_dollars: '0.4500',
      no_bid_dollars: '0.5400',
    };
    markets['PS-3'] = {
      ticker: 'PS-3',
      event_ticker: 'EV-PS',
      title: 'Team wins by over 2.5',
      status: 'active',
      result: '',
      strike_type: 'greater',
      floor_strike: 2.5,
      custom_strike: { team: 'PS' },
      yes_bid_dollars: '0.5500',
      no_bid_dollars: '0.4400',
    };
    const psWhole = buildLegInstrument({
      legs: [{ ticker: 'PS-4', outcome: 'yes', tie: { ticker: 'PS-3', outcome: 'yes' } }],
      stakeBack: '0.5',
    });
    const psBuy = await player.call('events', {
      requestId: randomUUID(),
      data: {
        type: 'trade',
        instrument: psWhole,
        quantity: '100',
        price: '0.5',
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date(Date.now() - 35_000).toISOString(),
        note: '',
      },
    });
    assert.equal(psBuy.status, 200);
    const psSell = await player.call('events', {
      requestId: randomUUID(),
      data: {
        type: 'trade',
        instrument: psWhole,
        quantity: '-50',
        price: '0.55',
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date(Date.now() - 30_000).toISOString(),
        note: '',
      },
    });
    assert.equal(psSell.status, 200);
    const { id: _psid, providerId: _pspid, ...psRest } = psWhole;
    const editPartlySold = await admin.call('admin/entries/preview', {
      action: 'edit',
      entryId: psBuy.data.id,
      data: {
        type: 'trade',
        instrument: { ...psRest, stakeBack: '0.6' },
        quantity: '100',
        price: '0.6',
        fee: '0',
        platform: 'DraftKings',
        executedAt: new Date(Date.now() - 35_000).toISOString(),
        note: '',
      },
      reason: 'Change stakeBack on partly sold whole-line buy',
    });
    assert.equal(editPartlySold.status, 400);
  });
});
