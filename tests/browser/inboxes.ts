import { expect, type Browser, type BrowserContext } from '@playwright/test';

/** Exercise the combined view under two different account headers, without depending on mail delivery. */
export async function checkCombinedInbox(browser: Browser, session: BrowserContext) {
  const page = await browser.newPage({ storageState: await session.storageState(), serviceWorkers: 'block' });
  try {
    const accounts = [1, 2].map((id) => ({ id, email: 'user' + id + '@example.test', default: id === 1,
      name: 'User ' + id, notify: false, avatarAt: null, latestId: 0, unread: 1 }));
    let down = true;
    await page.route('**/api/auth/accounts', (r) => r.fulfill({ json: { accounts, max: 5 } }));
    await page.route('**/api/mail/threads?*', (r) => {
      const account = Number(r.request().headers()['x-wren-account']);
      if (down && account === 2) return r.fulfill({ status: 503, json: { error: 'Offline' } });
      const p = new URL(r.request().url()).searchParams;
      const total = p.get('unreadOnly') ? 1 : account === 1 ? 51 : 2;
      const start = (Number(p.get('page')) - 1) * 50;
      const threads = Array.from({ length: Math.max(0, Math.min(50, total - start)) }, (_, j) => ({
        id: start + j + 1, date: 1_700_000_000_000 - (start + j) * 1000 - account,
        subject: [p.get('q') || 'Message', account, start + j + 1].join(' '),
        participants: [{ name: 'Alex', address: 'alex@example.test', me: false }], unread: start + j === 0,
      }));
      return r.fulfill({ json: { threads, total } });
    });
    await page.goto('/all-inboxes');
    const list = page.getByRole('list', { name: 'All Inboxes' });
    await expect(list.getByRole('listitem')).toHaveCount(50);
    await expect(page.getByRole('alert').filter({ hasText: 'user2@example.test' })).toBeVisible();
    down = false;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(list.getByRole('listitem').nth(1)).toContainText('Message 2 1');
    await page.getByRole('button', { name: /Load older mail/ }).click();
    await expect(list.getByRole('listitem')).toHaveCount(53);
    await page.getByRole('button', { name: 'Unread', exact: true }).click();
    await expect(list.getByRole('listitem')).toHaveCount(2);
    const search = page.getByPlaceholder('Search across accounts');
    await search.fill('50% off');
    await search.press('Enter');
    await expect(list.getByText('50% off 2 1', { exact: true })).toBeVisible();
    await page.getByLabel('Filter by account').selectOption('2');
    await expect(list.getByRole('listitem')).toHaveCount(1);
    await page.setViewportSize({ width: 320, height: 700 });
    await expect(list.getByText('user2@example.test')).toBeVisible();
    await expect(list.getByRole('listitem')).toHaveAttribute('href', /^\/u\/2\/all-inboxes\/1\?/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await page.close();
  }
}

/** Simulate a device with no space left. Never submit the message to an actual provider. */
export async function checkOfflineStorage(browser: Browser, session: BrowserContext) {
  const page = await browser.newPage({ storageState: await session.storageState(), serviceWorkers: 'block' });
  try {
    await page.goto('/');
    await page.getByRole('button', { name: 'Compose', exact: true }).click();
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'onLine', { value: false });
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'wren:outbox') throw new DOMException('No space left', 'QuotaExceededError');
        return original.call(this, key, value);
      };
    });
    await page.route('**/api/compose/**', (r) => r.abort());
    const to = page.getByRole('combobox', { name: 'To recipients' });
    await to.fill('smoke@example.test');
    await to.press('Enter');
    await page.getByLabel('Subject', { exact: true }).fill('Offline persistence');
    const body = page.getByRole('textbox', { name: 'Message body' });
    await body.fill('Keep this version.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText(/Couldn’t save this message in Outbox/)).toBeVisible();
    await expect(body).toHaveText('Keep this version.');
    expect(await page.evaluate(() => localStorage.getItem('wren:outbox'))).toBeNull();
  } finally {
    await page.close();
  }
}
