import { chromium, expect } from '@playwright/test';
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const base = 'http://localhost:18101/';
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let outage = true;
  await page.route('**/api/pond', (route) =>
    outage
      ? route.fulfill({
          status: 502,
          contentType: 'text/plain',
          body: 'An error occurred while proxying this request',
        })
      : route.continue(),
  );
  await page.goto(base);
  await expect(page.getByRole('alert')).toContainText('temporarily unavailable');
  await expect(page.getByRole('alert')).not.toContainText('Unexpected token');
  outage = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: /Watch live graphs/ }).click();
  await page
    .getByRole('link', { name: 'View all trades by Odessa', exact: true })
    .locator('.ticker-player-chart')
    .click();
  await expect(page.getByRole('heading', { name: 'Odessa', exact: true })).toBeVisible();
  await expect(page.locator('.profile-trade')).toHaveCount(50);
  await page.getByRole('button', { name: 'Load older trades' }).click();
  await expect(page.locator('.profile-trade')).toHaveCount(100);
  await page.getByRole('button', { name: 'Load older trades' }).click();
  await expect(page.locator('.profile-trade')).toHaveCount(121);
  await expect(page.getByText('121 trades shown · Complete history')).toBeVisible();
  await expect(page.getByText(/REMOVED · Correction/)).toHaveCount(1);
  if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth))
    throw new Error('Mobile profile overflow');
  const profileUrl = page.url();
  await page.reload();
  await expect(page.locator('.profile-trade')).toHaveCount(50);
  await page.goto(base + '#ticker');
  await page.getByRole('link', { name: 'View all trades by Odessa', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Odessa', exact: true })).toBeVisible();
  await page.goto(base);
  await page.locator('input[name=name]').fill('Odessa');
  await page.locator('input[name=password]').fill('123456');
  await page.getByRole('button', { name: 'Enter the pond →', exact: true }).click();
  await expect(page.locator('.portfolio-grid')).toBeVisible();
  await page.locator('.portfolio-grid').getByRole('link', { name: 'Odessa', exact: true }).click();
  await expect(page.locator('.profile-trade')).toHaveCount(50);
  await page.goBack();
  await page.getByRole('button', { name: /Fullscreen ticker/ }).click();
  await page.getByRole('link', { name: 'View all trades by Odessa', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Odessa', exact: true })).toBeVisible();
  await expect(page).toHaveURL(profileUrl);
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(
    'Browser passed: exact proxy-error recovery; anonymous directory/ticker/deep links; 121-trade pagination; signed-in dashboard/fullscreen links; mobile layout',
  );
} finally {
  await browser.close();
}
