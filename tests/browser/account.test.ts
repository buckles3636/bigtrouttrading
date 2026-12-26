// Mail, confirmation and password reset in a real browser. Needs `npm run build` first.
// SCREENSHOTS=folder also saves what each step looks like.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { fakeSmtp } from '../integration/fake-smtp.ts';
import { JOINING_PASSWORD, skip, startStack, type Stack } from '../integration/stack.ts';

for (const width of [1280, 390])
  describe(`account at ${width} px`, { skip }, () => {
    let stack: Stack, browser: Browser, page: Page, smtp: Awaited<ReturnType<typeof fakeSmtp>>;
    const errors: string[] = [];
    before(async () => {
      [stack, smtp, browser] = await Promise.all([
        startStack({
          MAIL_CONFIGURED: 'true',
          COMPETITION_START: new Date(Date.now() - 89 * 86_400_000).toISOString(),
        }),
        fakeSmtp(),
        chromium.launch(),
      ]);
      await stack.demo();
      page = await browser.newPage({ viewport: { width, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => {
        if (m.text().includes('Content Security Policy')) errors.push(m.text());
      });
    });
    after(async () => {
      await browser?.close();
      await Promise.all([stack?.stop(), smtp?.stop()]);
    });

    const button = (name: string | RegExp) => page.getByRole('button', { name });
    async function look(name: string) {
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      if (process.env.SCREENSHOTS)
        await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${width}.png` });
    }
    /** Sends what is queued and returns the link in the newest mail. */
    async function mailedLink() {
      await stack.worker(smtp.env);
      return /http\S+/.exec(smtp.received.at(-1)!.text)![0];
    }

    test('sign-up with an email, then confirming it from the mail', async () => {
      await page.goto(stack.origin);
      await button('New participant').click();
      await page.getByLabel('Full name').fill('Nellie Harper');
      await page.locator('input[name=registrationPassword]').fill(JOINING_PASSWORD);
      await page.locator('input[name=password]').fill('first-pass');
      await page.locator('input[name=confirmPassword]').fill('first-pass');
      await page.getByLabel(/^Email/).fill('nellie@inbox.test');
      await page.getByLabel(/^Email/).scrollIntoViewIfNeeded();
      await look('sign-up');
      await button('I’ve finished reading the rules').click();
      await page.getByRole('checkbox', { name: /I’ve read and agree/ }).check();
      await page.getByRole('checkbox', { name: /I have designated/ }).check();
      await button(/Create account/).click();
      await expect(page.getByText('Your email is not confirmed yet')).toBeVisible();
      await page.getByText('Your email is not confirmed yet').scrollIntoViewIfNeeded();
      await look('reminder');

      await page.goto(await mailedLink());
      await expect(page.getByRole('heading', { name: 'Email confirmed.' })).toBeVisible();
      assert.equal(new URL(page.url()).hash, '');
      await look('confirmed');
      await button(/To the pond/).click();
      await expect(page.getByRole('heading', { name: 'THE POND.' })).toBeVisible();
      await expect(page.getByText('Your email is not confirmed yet')).toHaveCount(0);
    });

    test('changing the address in the account panel', async () => {
      await button('Account').click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByText('Confirmed', { exact: true })).toBeVisible();
      await dialog.getByLabel('New email').fill('harper@inbox.test');
      await dialog.getByLabel('Current password').fill('wrong');
      await dialog.getByRole('button', { name: 'Change email' }).click();
      await expect(dialog.getByRole('alert')).toContainText('Current password is incorrect');
      await dialog.getByLabel('Current password').fill('first-pass');
      await dialog.getByRole('button', { name: 'Change email' }).click();
      await expect(dialog.getByRole('status')).toContainText('harper@inbox.test');
      await expect(dialog.getByText('Not confirmed')).toBeVisible();
      await look('account');
      await dialog.getByRole('button', { name: 'Close account' }).click();
      await page.goto(await mailedLink());
      await expect(page.getByRole('heading', { name: 'Email confirmed.' })).toBeVisible();
      await button(/To the pond/).click();
      await button('Sign out').click();
    });

    test('forgotten password, from the request to the next sign-in', async () => {
      await button('Forgot your password?').click();
      await look('forgot');
      await page.getByLabel('Full name or email').fill('harper@inbox.test');
      await button(/Send me a link/).click();
      await expect(page.getByText('a reset link is on its way')).toBeVisible();
      await look('forgot-sent');
      const link = await mailedLink();
      await page.goto(link);
      await expect(page.getByText('Nellie Harper')).toBeVisible();
      await expect(page.locator('input[name=username]')).toBeHidden();
      assert.equal(new URL(page.url()).hash, '');
      await page.getByLabel('New password', { exact: false }).first().fill('second-pass');
      await page.getByLabel('Repeat new password').fill('different');
      await button('Set new password').click();
      await expect(page.getByRole('alert')).toContainText('must match');
      await look('reset');
      await page.getByLabel('Repeat new password').fill('second-pass');
      await button('Set new password').click();
      await expect(page.getByText('Password changed. Sign in')).toBeVisible();
      await page.getByLabel('Full name').fill('Nellie Harper');
      await page.getByLabel('Personal password').fill('second-pass');
      await button(/Enter the pond/).click();
      await expect(page.getByRole('heading', { name: 'THE POND.' })).toBeVisible();

      await page.goto('about:blank');
      await page.goto(link);
      await expect(page.getByText('has expired or was already used')).toBeVisible();
      await look('spent');
      assert.deepEqual(errors, []);
    });
  });
