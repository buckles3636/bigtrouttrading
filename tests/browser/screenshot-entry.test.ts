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
});
