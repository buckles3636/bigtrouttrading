import { chromium } from '@playwright/test';
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const calls = { pond: 0, board: 0 };
  let conditional = false;
  page.on('request', (r) => {
    if (r.url().endsWith('/api/pond')) calls.pond++;
    if (r.url().endsWith('/api/public-board')) {
      calls.board++;
      if (r.headers()['if-none-match']) conditional = true;
    }
  });
  await page.clock.install();
  await page.goto('http://localhost:18101');
  await page.getByRole('heading', { name: 'Dive back in.' }).waitFor();
  await page.waitForTimeout(500);
  const anonymous = calls.pond;
  await page.clock.fastForward(16000);
  await page.waitForTimeout(250);
  if (calls.pond !== anonymous) throw new Error('Anonymous private polling continued');
  await page.getByRole('button', { name: 'New participant', exact: true }).click();
  if ((await page.locator('input[name=password]').getAttribute('minlength')) !== '6')
    throw new Error('Six-character UI minimum missing');
  await page.getByRole('button', { name: 'Watch live graphs', exact: false }).click();
  await page.locator('.ticker-screen').waitFor();
  await page.waitForResponse((r) => r.url().endsWith('/api/public-board')).catch(() => {});
  await page.clock.fastForward(16000);
  await page.waitForTimeout(250);
  if (!conditional) throw new Error('Conditional graph refresh missing');
  const hiddenStart = calls.board;
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.fastForward(45000);
  await page.waitForTimeout(250);
  if (calls.board !== hiddenStart) throw new Error('Hidden page kept polling');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(250);
  await page
    .getByRole('button', { name: /Exit|Back to homepage/ })
    .first()
    .click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('input[name=name]').fill('Odessa');
  await page.locator('input[name=password]').fill('123456');
  await page.getByRole('button', { name: 'Enter the pond', exact: false }).click();
  await page.getByRole('heading', { name: 'THE POND.' }).waitFor();
  const boardBefore = calls.board;
  await page.getByRole('button', { name: 'Fullscreen ticker', exact: false }).click();
  await page.clock.fastForward(16000);
  await page.waitForTimeout(250);
  if (calls.board !== boardBefore)
    throw new Error('Signed-in ticker unnecessarily polled public board');
  await page.evaluate(async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
  });
  await page.setViewportSize({ width: 390, height: 844 });
  if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth))
    throw new Error('Mobile overflow');
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(
    'Browser checks passed: minimum length, stopped anonymous/hidden polling, conditional refresh, login, single signed-in ticker loop, mobile layout',
  );
} finally {
  await browser.close();
}
