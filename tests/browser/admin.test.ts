// Every admin action in a real browser, on demo data. Needs `npm run build` first.
// SCREENSHOTS=folder also saves what each step looks like.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { chromium, expect as baseExpect, type Browser, type Page } from '@playwright/test';
import { skip, startStack, type Stack } from '../integration/stack.ts';

// Generous, for busy machines.
const expect = baseExpect.configure({ timeout: 15_000 });
const PASSWORD = 'keeper-of-the-pond';

for (const width of [1280, 390])
  describe(`admin at ${width} px`, { skip }, () => {
    let stack: Stack, browser: Browser, page: Page;
    const errors: string[] = [];
    before(async () => {
      [stack, browser] = await Promise.all([
        startStack({ COMPETITION_START: new Date(Date.now() - 89 * 86_400_000).toISOString() }),
        chromium.launch(),
      ]);
      await stack.demo();
      page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => {
        if (m.text().includes('Content Security Policy')) errors.push(m.text());
      });
    });
    after(async () => {
      await browser?.close();
      await stack?.stop();
    });

    const button = (name: string | RegExp) => page.getByRole('button', { name });
    const dialog = () => page.getByRole('dialog');
    const rows = () => page.locator('.entry-row');
    const tab = (name: string) => page.locator('.admin .tabs').getByText(name).click();
    async function look(name: string) {
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      if (process.env.SCREENSHOTS)
        await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${width}.png` });
    }
    const search = (text: string) => page.getByRole('searchbox').fill(text);
    const value = (row: string, column: 1 | 2) =>
      dialog()
        .getByRole('row', { name: new RegExp('^' + row) })
        .getByRole('cell')
        .nth(column - 1);

    test('the setup link, a short password, then signing in', async () => {
      const { stdout } = await stack.admin('create', 'Pond Keeper');
      await page.goto(/http\S+/.exec(stdout)![0]);
      await page.getByLabel('New password', { exact: false }).first().fill('too-short');
      await expect(page.getByText('At least 12 characters')).toBeVisible();
      await page.getByLabel('New password', { exact: false }).first().fill(PASSWORD);
      await page.getByLabel('Repeat new password').fill(PASSWORD);
      await button('Set new password').click();
      await page.getByLabel('Full name').fill('Pond Keeper');
      await page.locator('input[name=password]').fill(PASSWORD);
      await button(/Enter the pond/).click();
      await expect(page.getByRole('link', { name: 'Admin desk →' })).toBeVisible();
      await expect(button('My positions')).toHaveCount(0);
      await expect(page.getByText('YOUR PORTFOLIO')).toHaveCount(0);
      await page.evaluate(() => scrollTo(0, 0));
      await look('admin-home');
      await page.getByRole('link', { name: 'Admin desk →' }).click();
      await expect(rows().first()).toBeVisible();
      await expect(rows().first()).not.toContainText(/:\d\d:\d\d/);
      await look('admin-trades');
    });

    test('editing a trade shows the effect before saving it', async () => {
      await page.getByLabel('Player').selectOption({ label: 'Bram Tolliver' });
      await search('caddis');
      await expect(page.getByText('1 entry, newest first')).toBeVisible();
      await rows().getByRole('button', { name: 'Edit' }).click();
      const price = dialog().getByLabel('Price per unit (USD)');
      await price.fill(String(Number(await price.inputValue()) + 1));
      await dialog().getByLabel('Reason').fill('Statement shows a higher price');
      await look('admin-edit');
      await dialog().getByRole('button', { name: 'Preview →' }).click();
      await expect(dialog().getByText('Check it first')).toBeVisible();
      assert.notEqual(await value('Value', 1).innerText(), await value('Value', 2).innerText());
      await look('admin-edit-preview');
      // Going back keeps what was typed.
      await dialog().getByRole('button', { name: '← Back' }).click();
      await expect(dialog().getByLabel('Reason')).toHaveValue('Statement shows a higher price');
      await dialog().getByRole('button', { name: 'Preview →' }).click();
      await dialog().getByRole('button', { name: 'Save the correction' }).click();
      await expect(page.getByText('Entry corrected.')).toBeVisible();
      await expect(rows().filter({ hasText: 'Statement shows a higher price' })).toHaveCount(1);
    });

    test('adding a trade and a cash entry', async () => {
      await search('');
      await button('+ Add an entry').click();
      await dialog().getByLabel('What did you trade?').selectOption('custom');
      await dialog().getByLabel('Unique name').fill('Lantern Pier share');
      await dialog().getByLabel('Price per unit (USD)').fill('2');
      await dialog().getByLabel('Number of units').fill('5');
      await dialog()
        .getByRole('combobox', { name: /^Platform/ })
        .selectOption('Fidelity');
      await dialog().getByLabel('Reason').fill('Reported by phone');
      await dialog().getByRole('button', { name: 'Preview →' }).click();
      await expect(dialog().getByText(/has no price yet/)).toBeVisible();
      await look('admin-add-preview');
      await dialog().getByRole('button', { name: 'Add this entry' }).click();
      await expect(rows().filter({ hasText: 'Lantern Pier share' })).toHaveCount(1);

      await button('+ Add an entry').click();
      await dialog().getByRole('button', { name: 'Cash movement' }).click();
      await dialog().getByRole('combobox', { name: /^Type/ }).selectOption('fee');
      await dialog().getByLabel('Amount (USD)').fill('1.50');
      await dialog().getByLabel('Reason').fill('Exchange fee from the statement');
      await dialog().getByRole('button', { name: 'Preview →' }).click();
      await dialog().getByRole('button', { name: 'Add this entry' }).click();
      await expect(rows().filter({ hasText: 'Fee · $1.50' })).toHaveCount(1);
    });

    test('recording a price for it', async () => {
      await tab('Prices');
      await expect(page.getByLabel('Instrument')).toContainText('no price yet');
      await page.getByLabel('Fair value per unit (USD)').fill('2.10');
      await page
        .getByLabel('Evidence and valuation method')
        .fill('Quoted by the pier office today');
      await look('admin-prices');
      await button('Record reviewed valuation').click();
      await expect(page.getByText('Reviewed price recorded')).toBeVisible();
    });

    test('removing a trade keeps it on record', async () => {
      await tab('Trades');
      await search('lantern');
      await expect(page.getByText('1 entry, newest first')).toBeVisible();
      await rows().getByRole('button', { name: 'Remove' }).click();
      await dialog().getByLabel('Reason').fill('Reported twice');
      await dialog().getByRole('button', { name: 'Preview →' }).click();
      await look('admin-remove-preview');
      await dialog().getByRole('button', { name: 'Remove this entry' }).click();
      await expect(page.getByText('Entry removed.')).toBeVisible();
      await expect(rows()).toHaveCount(0);
      await page.getByLabel('Show removed').check();
      await expect(rows()).toHaveCount(1);
      await expect(rows()).toContainText('Removed by admin');
      await look('admin-removed');
    });

    test('a one-time reset link', async () => {
      await tab('Players');
      const row = page.locator('.player-row').filter({ hasText: 'Odessa Quill' });
      await expect(row).toBeVisible();
      await look('admin-players');
      await row.getByRole('button', { name: 'Reset link' }).click();
      await dialog().getByRole('button', { name: 'Make a one-time link' }).click();
      const link = dialog().getByLabel('One-time reset link');
      await expect(link).toHaveValue(/#reset\/[a-f0-9]{64}$/);
      await look('admin-reset-link');
      await dialog().getByRole('button', { name: 'Close reset link' }).click();
    });

    test('the log and the mail status', async () => {
      await tab('Log');
      await expect(page.locator('.log-row')).toHaveCount(6);
      await expect(page.locator('.log-row').first()).toContainText('Made a reset link');
      await look('admin-log');
      await tab('Mail');
      await expect(page.getByText('Mail is off.')).toBeVisible();
      await look('admin-mail');
    });

    test('everyone sees the corrections', async () => {
      await page.getByRole('link', { name: '← The pond' }).click();
      await button('Big Trout Tape').click();
      const edited = page.locator('.tape-row').filter({ hasText: 'Edited by admin' });
      await expect(edited).toContainText('Statement shows a higher price');
      await expect(edited).toContainText('Was: Bought');
      await edited.scrollIntoViewIfNeeded();
      await look('admin-tape');
      await edited.getByRole('link').click();
      const position = page.locator('.position').filter({ hasText: 'Edited by admin' });
      await position.scrollIntoViewIfNeeded();
      await expect(position).toContainText('Was: Bought');
      await look('admin-profile');
      assert.deepEqual(errors, []);
    });
  });
