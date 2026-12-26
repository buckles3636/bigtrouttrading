// The built site in a real browser, served by the real API. Needs `npm run build` first.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { JOINING_PASSWORD, skip, startStack, type Stack } from '../integration/stack.ts';

const PHONE = { width: 390, height: 844 };
const player = 'Odessa Quill';

describe('site', { skip }, () => {
  let stack: Stack, browser: Browser, page: Page;
  const errors: string[] = [];
  const open = async () => {
    const tab = await browser.newPage({ viewport: PHONE });
    tab.on('pageerror', (e) => errors.push(e.message));
    tab.on('console', (m) => {
      if (m.text().includes('Content Security Policy')) errors.push(m.text());
    });
    return tab;
  };
  const fitsPhone = () =>
    expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);

  before(async () => {
    stack = await startStack({
      COMPETITION_START: new Date(Date.now() - 89 * 86_400_000).toISOString(),
    });
    await stack.demo();
    browser = await chromium.launch();
    page = await open();
  });
  after(async () => {
    await browser?.close();
    await stack?.stop();
  });

  test('a visitor recovers from a proxy error and opens a player from the ticker', async () => {
    let outage = true;
    await page.route('**/api/pond', (route) =>
      outage ? route.fulfill({ status: 502, body: 'proxy error text' }) : route.continue(),
    );
    await page.goto(stack.origin);
    await expect(page.getByRole('alert')).toContainText('temporarily unavailable');
    outage = false;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.getByRole('button', { name: /Watch live graphs/ }).click();
    await page
      .getByRole('link', { name: `View all trades by ${player}`, exact: true })
      .locator('.ticker-player-chart')
      .click();
    await expect(page.getByRole('heading', { name: player, exact: true })).toBeVisible();
    await expect(page.locator('.profile-trade.position').first()).toBeVisible();
    await fitsPhone();
    await page.reload();
    await expect(page.locator('.profile-trade.position').first()).toBeVisible();
  });

  test('registration needs the rules read, then an entry reaches the tape', async () => {
    await page.goto(stack.origin);
    await page.getByRole('button', { name: 'New participant', exact: true }).click();
    await expect(page.locator('input[name=password]')).toHaveAttribute('minlength', '6');
    await page.getByLabel('Full name').fill('Nellie Harper');
    await page.locator('input[name=registrationPassword]').fill(JOINING_PASSWORD);
    await page.locator('input[name=password]').fill('browser-pass');
    await page.locator('input[name=confirmPassword]').fill('browser-pass');
    const agreement = page.getByRole('checkbox', { name: /I’ve read and agree/ });
    await expect(agreement).toBeDisabled();
    await page.getByRole('button', { name: 'I’ve finished reading the rules' }).click();
    await agreement.check();
    await page.getByRole('checkbox', { name: /I have designated exactly \$100/ }).check();
    await page.getByRole('button', { name: /Create account/ }).click();
    await expect(page.getByRole('heading', { name: 'THE POND.' })).toBeVisible();

    await page.getByRole('button', { name: '+ Publish a trade' }).click();
    await page.getByRole('button', { name: 'Cash movement' }).click();
    await page.getByLabel('Type').selectOption('funding');
    await page.getByLabel(/^Funding/).fill('-1.5');
    await page.getByLabel('Notes').fill('Funding paid');
    await page.getByRole('button', { name: 'Publish to the tape' }).click();
    await expect(page.getByText('Published to the Big Trout Tape.')).toBeVisible();
    await fitsPhone();
  });

  test('changed rules must be accepted before carrying on', async () => {
    await stack.db.query("UPDATE users SET rules_version='outdated' WHERE name='Nellie Harper'");
    await page.reload();
    const dialog = page.getByRole('dialog');
    const accept = dialog.getByRole('button', { name: 'Accept updated rules' });
    await expect(accept).toBeDisabled();
    await dialog.getByRole('button', { name: 'I’ve finished reading the rules' }).click();
    await dialog.getByRole('checkbox').check();
    await accept.click();
    await expect(dialog).toHaveCount(0);
  });

  test('a hidden page stops polling', async () => {
    const visitor = await open();
    let calls = 0;
    const isPoll = (url: string) => /\/api\/(pond|public-board)$/.test(url);
    visitor.on('request', (r) => {
      if (isPoll(r.url())) calls++;
    });
    await visitor.clock.install();
    const first = visitor.waitForResponse((r) => isPoll(r.url()));
    await visitor.goto(stack.origin);
    await first;
    // Wait until the first poll has rendered so visiblePoll has scheduled the next timer.
    await expect(visitor.getByRole('heading', { name: 'THE POND.' })).toBeVisible();
    const second = visitor.waitForResponse((r) => isPoll(r.url()));
    await visitor.clock.fastForward(16000);
    await second;
    assert.ok(calls >= 2);
    // Let the second poll's finally block run before hiding the tab.
    await visitor.evaluate(() => new Promise((done) => queueMicrotask(() => done(undefined))));
    await visitor.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const before = calls;
    await visitor.clock.fastForward(45000);
    await visitor.evaluate(() => new Promise((done) => queueMicrotask(() => done(undefined))));
    assert.equal(calls, before);
    // Becoming visible resumes polling immediately.
    const resumed = visitor.waitForResponse((r) => isPoll(r.url()));
    await visitor.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await resumed;
    assert.ok(calls > before);
    await visitor.close();
    assert.deepEqual(errors, []);
  });
});

describe('sandbox site', { skip }, () => {
  let stack: Stack, browser: Browser;
  before(async () => {
    stack = await startStack({ APP_ENV: 'sandbox' });
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    await stack?.stop();
  });

  test('loads under /dev/ and says the money is simulated', async () => {
    const page = await browser.newPage({ viewport: PHONE });
    await page.goto(stack.origin + '/dev/');
    await expect(page.getByText('PUBLIC SANDBOX', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Dive back in.' })).toBeVisible();
  });
});
