// Drives the built screenshot review UI at 390 px with mocked APIs (no paid calls or database).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium, expect, type Browser } from '@playwright/test';

const root = new URL('../../dist', import.meta.url).pathname;
const types: Record<string, string> = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
};
const csp =
  "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

// Tiny valid 2x2 PNG bytes for browser file input upload (canvas re-encodes it to JPEG!).
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('screenshot entry UI', () => {
  let server: ReturnType<typeof createServer>;
  let browser: Browser;
  let url: string;

  before(async () => {
    server = createServer((req, res) => {
      const p = root + (req.url === '/' ? '/index.html' : req.url!.split('?')[0]);
      if (!existsSync(p)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': types[extname(p)] || 'application/octet-stream',
        'Content-Security-Policy': csp,
      });
      res.end(readFileSync(p));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    browser = await chromium.launch({ args: ['--no-sandbox'] });
  });

  after(async () => {
    await browser?.close();
    server?.close();
  });

  const makePond = (screenshotEnabled: boolean) => ({
    needsRulesAcceptance: false,
    alpacaConfigured: true,
    screenshotEnabled,
    me: {
      id: '00000000-0000-4000-8000-000000000001',
      name: 'Marlow Finch',
      role: 'participant',
      player: true,
    },
    portfolios: [
      {
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Marlow Finch',
        cash: '100',
        capital: '100',
        withdrawn: '0',
        fees: '0',
        equity: '100',
        prizeValue: '100',
        buyInNumber: 1,
        rebuys: 0,
        invested: '0',
        rebuyTotal: '0',
        rebuyAmount: null,
        rebuyRequired: false,
        profit: '0',
        holdings: [],
        history: [],
      },
    ],
    tape: [],
    tapeValues: {},
    settlements: [],
    serverTime: new Date().toISOString(),
    scoringStatus: 'Live standings',
  });

  test('hides screenshot tab completely when OpenAI is not configured', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.route('**/api/**', async (route) => {
      const name = new URL(route.request().url()).pathname.split('/api/')[1];
      if (name === 'config')
        return route.fulfill({
          json: {
            sandbox: false,
            competition: {
              start: '2026-09-29T17:00:00Z',
              end: '2027-12-29T18:00:00Z',
              timezone: 'America/Chicago',
            },
            stake: '100',
            rebuyBelow: '20',
          },
        });
      if (name === 'rules') return route.fulfill({ json: { text: '# Rules', version: 'v' } });
      return route.fulfill({ json: makePond(false) });
    });
    await page.goto(url);
    await page.getByRole('button', { name: '+ Publish a trade' }).click();
    await expect(page.getByRole('button', { name: 'From a screenshot' })).toHaveCount(0);
    await expect(page.getByLabel('What did you trade?')).toBeVisible();
    await page.close();
  });

  test('uploads, re-encodes to JPEG, reviews cards with warnings, and batch-posts at 390 px', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    let uploadedImages: string[] = [];
    const postedEvents: any[] = [];

    await page.route('**/api/**', async (route) => {
      const name = new URL(route.request().url()).pathname.split('/api/')[1];
      if (name === 'config')
        return route.fulfill({
          json: {
            sandbox: false,
            competition: {
              start: '2026-09-29T17:00:00Z',
              end: '2027-12-29T18:00:00Z',
              timezone: 'America/Chicago',
            },
            stake: '100',
            rebuyBelow: '20',
          },
        });
      if (name === 'rules') return route.fulfill({ json: { text: '# Rules', version: 'v' } });
      if (name === 'screenshot-trades/status')
        return route.fulfill({ json: { enabled: true, dailyLimit: 20, used: 2, remaining: 18 } });
      if (name === 'screenshot-trades/read') {
        uploadedImages = route.request().postDataJSON().images;
        return route.fulfill({
          json: {
            warnings: [],
            quota: { dailyLimit: 20, used: 3, remaining: 17 },
            trades: [
              {
                id: 'card-0',
                selected: true,
                action: 'buy',
                kind: 'prediction',
                platform: 'DraftKings',
                bet: 'Jaguars -6.5',
                matchQuality: 'closest',
                closestNote: 'Closest match: over 7.5 (YES) instead of Jaguars -6.5',
                instrument: {
                  id: 'kalshi:KXNFLSPREAD-27JAN02WASJAC-JAC7:yes',
                  label: 'Jacksonville wins by over 7.5 points',
                  kind: 'prediction',
                  multiplier: '1',
                  currency: 'USD',
                  provider: 'kalshi',
                  providerId: 'KXNFLSPREAD-27JAN02WASJAC-JAC7',
                  outcome: 'yes',
                },
                quantity: '95.45',
                price: '0.523834468308',
                fee: '0',
                stake: '50',
                payout: '95.45',
                odds: '-110',
                executedAt: new Date().toISOString(),
                livePrice: '0.51',
                liveSource: 'Kalshi',
                status: 'open',
                bonusBet: false,
                alreadyDecided: false,
                warnings: [],
                missingFields: [],
                legs: [],
                alternatives: [
                  {
                    ticker: 'KXNFLSPREAD-27JAN02WASJAC-JAC5',
                    title: 'Jacksonville wins by over 5.5 points',
                    yesLabel: 'Jacksonville wins by over 5.5 points',
                    yesAsk: '0.58',
                    noAsk: '0.43',
                  },
                ],
                prefill: {
                  kind: 'prediction',
                  symbol: 'KXNFLSPREAD-27JAN02WASJAC-JAC7',
                  side: 'buy',
                  price: '0.523834468308',
                  quantity: '95.45',
                  platform: 'DraftKings',
                },
              },
              {
                id: 'card-1',
                selected: false,
                action: 'buy',
                kind: 'prediction',
                platform: 'FanDuel',
                bet: 'Chiefs ML',
                matchQuality: 'exact',
                closestNote: null,
                instrument: null,
                quantity: '50',
                price: '0.5',
                fee: '0',
                stake: '25',
                payout: '50',
                odds: '+100',
                executedAt: new Date().toISOString(),
                livePrice: null,
                liveSource: null,
                status: 'won',
                bonusBet: false,
                alreadyDecided: true,
                warnings: [
                  'This bet is already won. Decided bets cannot be added from a screenshot.',
                ],
                missingFields: [],
                legs: [],
                alternatives: [],
                prefill: {
                  kind: 'prediction',
                  symbol: '',
                  side: 'buy',
                  price: '0.5',
                  quantity: '50',
                  platform: 'FanDuel',
                },
              },
            ],
          },
        });
      }
      if (name === 'events') {
        postedEvents.push(route.request().postDataJSON());
        return route.fulfill({ json: { id: 'ev-1' } });
      }
      return route.fulfill({ json: makePond(true) });
    });

    await page.goto(url);
    await page.getByRole('button', { name: '+ Publish a trade' }).click();
    await expect(page.getByText(/Your screenshot is sent to OpenAI/)).toBeVisible();
    await expect(page.getByText(/18 of 20 reads left today/)).toBeVisible();

    await page.locator('.screenshot-drop input[type="file"]').setInputFiles({
      name: 'bet.png',
      mimeType: 'image/png',
      buffer: TINY_PNG,
    });
    await page.getByRole('button', { name: /Read screenshot/ }).click();
    await expect(page.getByText(/Closest match: over 7\.5/)).toBeVisible();
    await expect(page.getByText(/already won/)).toBeVisible();

    // Verify browser re-encoded the PNG upload to JPEG (starts with JPEG magic bytes FF D8 FF)
    assert.equal(uploadedImages.length, 1);
    const decoded = Buffer.from(uploadedImages[0], 'base64');
    assert.equal(decoded[0], 0xff);
    assert.equal(decoded[1], 0xd8);

    // Fits 390 px without horizontal overflow
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth > innerWidth ||
        [...document.querySelectorAll('.modal')].some((m) => m.scrollWidth > m.clientWidth),
    );
    assert.equal(overflow, false);

    // Decided card checkbox is disabled; only 1 trade selected
    await expect(page.locator('.review-card.decided input[type="checkbox"]')).toBeDisabled();
    await page.getByRole('button', { name: /Publish 1 trade to the tape/ }).click();
    await page.locator('.modal').waitFor({ state: 'detached' });

    assert.equal(postedEvents.length, 1);
    assert.equal(postedEvents[0].data.bet, 'Jaguars -6.5');
    assert.equal(postedEvents[0].data.platform, 'DraftKings');
    assert.deepEqual(errors, []);
    await page.close();
  });

  test('discloses whole-line contracts, keeps bet on manual pick, fixes one parlay leg, shows fee, and blocks oversell', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const postedEvents: any[] = [];

    await page.route('**/api/**', (route) => {
      const name = new URL(route.request().url()).pathname.replace(/^.*\/api\//, '');
      if (name === 'config')
        return route.fulfill({
          json: {
            sandbox: false,
            competition: {
              start: '2026-09-29T17:00:00Z',
              end: '2027-12-29T18:00:00Z',
              timezone: 'America/Chicago',
            },
            stake: '100',
            rebuyBelow: '20',
          },
        });
      if (name === 'rules') return route.fulfill({ json: { text: '# Rules', version: 'v' } });
      if (name === 'screenshot-trades/status')
        return route.fulfill({ json: { enabled: true, dailyLimit: 20, used: 0, remaining: 20 } });
      if (name === 'screenshot-trades/read') {
        return route.fulfill({
          json: {
            warnings: [],
            quota: { dailyLimit: 20, used: 1, remaining: 19 },
            holdings: [
              {
                id: 'kalshi:KXNFLSPREAD-JAC5:yes',
                providerId: 'KXNFLSPREAD-JAC5',
                outcome: 'yes',
                quantity: '25',
              },
            ],
            trades: [
              // C11 & C12: whole-number line with real contract + tie names, and a fee
              {
                id: 'card-whole',
                selected: true,
                action: 'buy',
                kind: 'prediction',
                platform: 'DraftKings',
                bet: 'Jaguars -3',
                eventSummary: 'Washington vs Jacksonville · 2027-01-10',
                matchQuality: 'exact',
                closestNote: null,
                instrument: {
                  id: 'kalshi:legs:abc',
                  label: 'Jaguars -3 · Jacksonville wins by over 3.5 points',
                  kind: 'prediction',
                  multiplier: '1',
                  currency: 'USD',
                  provider: 'kalshi',
                  providerId: 'LEGS-ABC',
                  legs: [
                    {
                      ticker: 'KXNFLSPREAD-JAC4',
                      outcome: 'yes',
                      bet: 'Jaguars -3',
                      tie: { ticker: 'KXNFLSPREAD-JAC3', outcome: 'yes' },
                    },
                  ],
                  stakeBack: '0.52',
                },
                quantity: '96.15',
                price: '0.52',
                fee: '1.50',
                leverage: '',
                stake: '50',
                payout: '96.15',
                odds: '-108',
                executedAt: new Date().toISOString(),
                executedLocal: null,
                maxSellQuantity: null,
                livePrice: '0.53',
                liveSource: 'Kalshi',
                status: 'open',
                bonusBet: false,
                alreadyDecided: false,
                warnings: [],
                missingFields: [],
                legs: [
                  {
                    bet: 'Jaguars -3',
                    matchQuality: 'exact',
                    closestNote: null,
                    ticker: 'KXNFLSPREAD-JAC4',
                    outcome: 'yes',
                    title: 'Jacksonville wins by over 3.5 points',
                    eventSummary: 'Washington vs Jacksonville · 2027-01-10',
                    yesAsk: '0.53',
                    noAsk: '0.48',
                    yesBid: '0.51',
                    noBid: '0.46',
                    tie: {
                      ticker: 'KXNFLSPREAD-JAC3',
                      outcome: 'yes',
                      title: 'Jacksonville wins by over 2.5 points',
                    },
                    alternatives: [],
                  },
                ],
                alternatives: [
                  {
                    ticker: 'KXNFLSPREAD-JAC5',
                    title: 'Jacksonville wins by over 4.5 points',
                    yesLabel: 'Jacksonville wins by over 4.5 points',
                    yesAsk: '0.46',
                    noAsk: '0.55',
                  },
                ],
                prefill: {
                  kind: 'prediction',
                  symbol: 'KXNFLSPREAD-JAC4',
                  side: 'buy',
                  price: '0.52',
                  quantity: '96.15',
                  platform: 'DraftKings',
                },
              },
              // C14: 2-leg parlay with one unmatched leg
              {
                id: 'card-parlay',
                selected: false,
                action: 'buy',
                kind: 'prediction',
                platform: 'DraftKings',
                bet: '2-leg parlay',
                matchQuality: 'none',
                closestNote: null,
                instrument: null,
                quantity: '100',
                price: '0.25',
                fee: '0',
                leverage: '',
                stake: '25',
                payout: '100',
                odds: '+300',
                executedAt: new Date().toISOString(),
                executedLocal: null,
                maxSellQuantity: null,
                livePrice: null,
                liveSource: null,
                status: 'open',
                bonusBet: false,
                alreadyDecided: false,
                warnings: [
                  'One or more parlay legs had no matching Kalshi contract. Choose a contract for each leg.',
                ],
                missingFields: ['contract'],
                legs: [
                  {
                    bet: 'Jaguars ML',
                    matchQuality: 'exact',
                    closestNote: null,
                    ticker: 'KXNFLGAME-JAC',
                    outcome: 'yes',
                    title: 'Jacksonville wins',
                    yesAsk: '0.60',
                    noAsk: '0.41',
                    yesBid: '0.59',
                    noBid: '0.40',
                    tie: null,
                    alternatives: [],
                  },
                  {
                    bet: 'Bruins ML',
                    matchQuality: 'none',
                    closestNote: null,
                    ticker: null,
                    outcome: null,
                    title: null,
                    yesAsk: null,
                    noAsk: null,
                    yesBid: null,
                    noBid: null,
                    tie: null,
                    alternatives: [
                      {
                        ticker: 'KXNHLGAME-BOS',
                        title: 'Boston Bruins win',
                        yesLabel: 'Boston Bruins win',
                        yesAsk: '0.54',
                        noAsk: '0.47',
                      },
                    ],
                  },
                ],
                alternatives: [],
                prefill: {
                  kind: 'prediction',
                  symbol: '',
                  side: 'buy',
                  price: '0.25',
                  quantity: '100',
                  platform: 'DraftKings',
                },
              },
              // B9: Sell exceeding holding (blocked checkbox)
              {
                id: 'card-oversell',
                selected: false,
                action: 'sell',
                kind: 'stock',
                platform: 'Robinhood',
                bet: null,
                matchQuality: 'exact',
                closestNote: null,
                instrument: {
                  id: 'stock:alpaca:AAPL',
                  label: 'AAPL',
                  kind: 'stock',
                  multiplier: '1',
                  currency: 'USD',
                  provider: 'alpaca',
                  providerId: 'AAPL',
                },
                quantity: '10',
                price: '200',
                fee: '0',
                leverage: '',
                stake: '',
                payout: '',
                odds: '',
                executedAt: new Date().toISOString(),
                executedLocal: null,
                maxSellQuantity: '5',
                livePrice: null,
                liveSource: 'Alpaca',
                status: 'open',
                bonusBet: false,
                alreadyDecided: false,
                warnings: ['You only hold 5 — reduce the quantity before posting.'],
                missingFields: [],
                legs: [],
                alternatives: [],
                prefill: {
                  kind: 'stock',
                  symbol: 'AAPL',
                  side: 'sell',
                  price: '200',
                  quantity: '10',
                  platform: 'Robinhood',
                },
              },
              // Minor 9: Unmatched sell card -> choosing held contract recalculates maxSellQuantity and unblocks!
              {
                id: 'card-unmatched-sell',
                selected: false,
                action: 'sell',
                kind: 'prediction',
                platform: 'DraftKings',
                bet: 'Jaguars -4.5',
                eventSummary: null,
                matchQuality: 'none',
                closestNote: null,
                instrument: null,
                quantity: '20',
                price: '0.60',
                fee: '0',
                leverage: '',
                stake: '',
                payout: '',
                odds: '',
                executedAt: new Date().toISOString(),
                executedLocal: null,
                maxSellQuantity: '0',
                livePrice: null,
                liveSource: null,
                status: 'open',
                bonusBet: false,
                alreadyDecided: false,
                warnings: [
                  'No matching Kalshi contract found. Choose one below or enter by hand.',
                  'No matching open holding found to sell.',
                ],
                missingFields: ['contract'],
                legs: [],
                alternatives: [
                  {
                    ticker: 'KXNFLSPREAD-JAC5',
                    title: 'Jacksonville wins by over 4.5 points',
                    yesLabel: 'Jacksonville wins by over 4.5 points',
                    yesAsk: '0.60',
                    noAsk: '0.41',
                  },
                ],
                prefill: {
                  kind: 'prediction',
                  symbol: '',
                  side: 'sell',
                  price: '0.60',
                  quantity: '20',
                  platform: 'DraftKings',
                },
              },
            ],
          },
        });
      }
      if (name === 'events') {
        postedEvents.push(route.request().postDataJSON());
        return route.fulfill({ json: { id: 'ev-ok' } });
      }
      return route.fulfill({ json: makePond(true) });
    });

    await page.goto(url);
    await page.getByRole('button', { name: '+ Publish a trade' }).click();
    await page.locator('.screenshot-drop input[type="file"]').setInputFiles({
      name: 'bet.png',
      mimeType: 'image/png',
      buffer: TINY_PNG,
    });
    await page.getByRole('button', { name: /Read screenshot/ }).click();

    // C12 + Blocking 5: Whole-number card names both contract, matchup/date, tie contract, and fee
    await expect(page.getByText(/Jacksonville wins by over 3\.5 points/)).toBeVisible();
    await expect(page.getByText(/Washington vs Jacksonville · 2027-01-10/)).toBeVisible();
    await expect(
      page.getByText(/Tie contract:.*Jacksonville wins by over 2\.5 points/),
    ).toBeVisible();
    await expect(page.getByText(/\+ \$1\.50 fee/)).toBeVisible();

    // B9: Oversell card checkbox is disabled until quantity is reduced
    const oversellCard = page.locator('.review-card').nth(2);
    await expect(oversellCard.locator('input[type="checkbox"]')).toBeDisabled();

    // Minor 9: Unmatched sell card starts disabled, then picking held contract unblocks & selects it!
    const unmatchedSellCard = page.locator('.review-card').nth(3);
    await expect(unmatchedSellCard.locator('input[type="checkbox"]')).toBeDisabled();
    await unmatchedSellCard.getByRole('button', { name: 'Choose another contract' }).click();
    await unmatchedSellCard.locator('.contract-row button', { hasText: 'YES' }).click();
    await expect(unmatchedSellCard.locator('input[type="checkbox"]')).toBeEnabled();
    await expect(unmatchedSellCard.locator('input[type="checkbox"]')).toBeChecked();

    // C11: Manually switching contract changes badge to "Chosen", drops tie promise, and preserves card.bet!
    const wholeCard = page.locator('.review-card').nth(0);
    await wholeCard.getByRole('button', { name: 'Choose another contract' }).click();
    await wholeCard.locator('.contract-row button', { hasText: 'YES' }).click();
    await expect(wholeCard.locator('.review-badge')).toHaveText('Chosen');
    await expect(wholeCard.getByText(/exact tie returns your stake/)).toHaveCount(0);

    // C14: Pick the unmatched 2nd leg of the parlay inline
    const parlayCard = page.locator('.review-card').nth(1);
    await parlayCard.getByRole('button', { name: 'Choose leg' }).click();
    await parlayCard.locator('.contract-row button', { hasText: 'YES' }).click();
    await expect(parlayCard.locator('.review-badge')).toHaveText('Chosen');

    // Publish all 3 ready cards (whole->chosen single + fixed 2-leg parlay + unblocked sell)
    await page.getByRole('button', { name: /Publish 3 trades to the tape/ }).click();
    await page.locator('.modal').waitFor({ state: 'detached' });

    assert.equal(postedEvents.length, 3);
    // C11: Real bet preserved on chosen single contract, fee preserved
    assert.equal(postedEvents[0].data.bet, 'Jaguars -3');
    assert.equal(postedEvents[0].data.fee, '1.5');
    assert.equal(postedEvents[0].data.instrument.providerId, 'KXNFLSPREAD-JAC5');
    // C14: Parlay posted with both legs
    assert.equal(postedEvents[1].data.instrument.legs.length, 2);
    assert.equal(postedEvents[1].data.instrument.legs[1].ticker, 'KXNHLGAME-BOS');
    // Minor 9: Unblocked sell posted as negative quantity
    assert.equal(postedEvents[2].data.quantity, '-20');
    await page.close();
  });
});
