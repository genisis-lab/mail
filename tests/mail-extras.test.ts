import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { get, getMeta, run } from '../src/server/db/index';
import { config } from '../src/server/config';
import { ingest } from '../src/server/mail/ingest';
import { continueParcelBackfill } from '../src/server/mail/parcel';
import { nextWakeAt } from '../src/server/jobs';
import { imageKey, remoteImages, serveImage, signImage, signedImages } from '../src/server/services/image-proxy';
import { harness } from './harness';

const h = harness();
const UPS = '1ZA0T5770319884736';
let n = 0;
const receive = (opts: { from: string; subject: string; text?: string; html?: string; headers?: string[]; date?: number }) => {
  const id = `<x${++n}.${Date.now()}@ext.example>`;
  const body = opts.html ? ['Content-Type: text/html; charset=utf-8', '', opts.html] : ['Content-Type: text/plain; charset=utf-8', '', opts.text ?? 'Hello'];
  const raw = [`From: ${opts.from}`, 'To: Ada Admin <admin@wren.test>', `Subject: ${opts.subject}`, `Message-ID: ${id}`, ...(opts.headers ?? []), `Date: ${new Date(opts.date ?? Date.now() - 3600_000 + n * 1000).toUTCString()}`, 'MIME-Version: 1.0', ...body, ''].join('\r\n');
  return ingest(Buffer.from(raw), { rcptTo: ['admin@wren.test'], source: 'resend' }).then(() => get<any>('SELECT * FROM messages WHERE message_id = ?', [id.slice(1, -1)])!);
};

beforeAll(async () => {
  await h.setup();
  await h.login('admin@wren.test', 'a very long password');
});
afterEach(() => {
  config.imageProxy = true;
});

describe('image proxy', () => {
  const key = imageKey('a test secret that is long enough');
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const req = (url: string, sig = signImage(url, key)) => new Request(`https://mail.example/api/img/${sig}?u=${encodeURIComponent(url)}`);
  const upstream = (body: BodyInit, headers: Record<string, string>, status = 200) => async () => new Response(body, { status, headers });

  it('finds the remote pictures in an email', () => {
    const html = `<img src="https://images.shopcdn.com/a.png?x=1&amp;y=2"><td background='//images.shopcdn.com/bg.jpg'>
      <div style="background-image: url(&quot;https://images.shopcdn.com/c.gif&quot;)"></div><img src="cid:logo"><img src="data:image/png;base64,AAA">`;
    expect(remoteImages(html).sort()).toEqual(['https://images.shopcdn.com/a.png?x=1&y=2', 'https://images.shopcdn.com/bg.jpg', 'https://images.shopcdn.com/c.gif']);
  });

  it('signs responsive and poster images for the Mac reader', () => {
    const html = '<video poster="//cdn.test/preview.jpg"><source srcset="cid:one 1x, //cdn.test/two 2x, https://cdn.test/large,a.png 3x">';
    expect(remoteImages(html).sort()).toEqual(['https://cdn.test/large,a.png', 'https://cdn.test/preview.jpg', 'https://cdn.test/two']);
  });

  it('passes on a picture Wren signed, with headers that keep it inert', async () => {
    const res = await serveImage(req('https://images.shopcdn.com/a.png'), key, { fetch: upstream(png, { 'Content-Type': 'image/png' }) as typeof fetch });
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=86400');
    expect(res.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('refuses anything else: unsigned, private addresses, non-pictures, errors, huge files', async () => {
    const fetchPng = upstream(png, { 'Content-Type': 'image/png' }) as typeof fetch;
    expect((await serveImage(req('https://images.shopcdn.com/a.png', 'x'.repeat(22)), key, { fetch: fetchPng })).status).toBe(403);
    expect((await serveImage(req('https://images.shopcdn.com/b.png', signImage('https://images.shopcdn.com/a.png', key)), key, { fetch: fetchPng })).status).toBe(403);
    expect((await serveImage(req('http://localhost:8080/a.png'), key, { fetch: fetchPng })).status).toBe(400);
    expect((await serveImage(req('http://192.168.1.1/a.png'), key, { fetch: fetchPng })).status).toBe(400);
    expect((await serveImage(req('https://images.shopcdn.com/page'), key, { fetch: upstream('<html>', { 'Content-Type': 'text/html' }) as typeof fetch })).status).toBe(415);
    expect((await serveImage(req('https://images.shopcdn.com/gone.png'), key, { fetch: upstream('', { 'Content-Type': 'image/png' }, 404) as typeof fetch })).status).toBe(502);
    expect((await serveImage(req('https://images.shopcdn.com/huge.png'), key, { fetch: upstream(png, { 'Content-Type': 'image/png', 'Content-Length': String(50 * 1024 * 1024) }) as typeof fetch })).status).toBe(413);
    expect((await serveImage(new Request(req('https://images.shopcdn.com/a.png').url, { method: 'POST' }), key, { fetch: fetchPng })).status).toBe(405);
  });

  it('answers from the edge cache the second time', async () => {
    const store = new Map<string, Response>();
    const cache = { match: async (r: Request) => store.get(r.url)?.clone(), put: async (r: Request, res: Response) => void store.set(r.url, res) } as unknown as Cache;
    let calls = 0;
    const fetchOnce = (async () => (calls++, new Response(png, { headers: { 'Content-Type': 'image/png' } }))) as typeof fetch;
    await serveImage(req('https://images.shopcdn.com/a.png'), key, { fetch: fetchOnce, cache });
    const again = await serveImage(req('https://images.shopcdn.com/a.png'), key, { fetch: fetchOnce, cache });
    expect(calls).toBe(1);
    expect(again.headers.get('Cache-Control')).toBe('private, max-age=86400');
    expect(new Uint8Array(await again.arrayBuffer())).toEqual(png);
  });

  it('signs the pictures of the messages it shows, unless self-hosted', async () => {
    const m = await receive({ from: 'News <news@shop.example>', subject: 'Pictures', html: '<p>Hi</p><img src="https://images.shopcdn.com/hero.jpg">' });
    const msg = (await h.call('GET', `/api/mail/threads/${m.thread_id}`)).body.messages[0];
    expect(msg.images).toEqual({ 'https://images.shopcdn.com/hero.jpg': expect.any(String) });
    expect(signedImages('<img src="https://images.shopcdn.com/hero.jpg">')).toEqual(msg.images);
    config.imageProxy = false;
    expect((await h.call('GET', `/api/mail/threads/${m.thread_id}`)).body.messages[0].images).toBeUndefined();
  });
});

describe('packages page, notifications and search', () => {
  it('lists each package once, with its conversation', async () => {
    const t0 = Date.now() - 3 * 86_400_000;
    await receive({ from: "Macy's <CustomerService@oes.macys.com>", subject: 'Your order has shipped', text: `Order Number: 4795458681\nTracking number: ${UPS}`, date: t0 });
    const delivered = await receive({ from: 'UPS <mcinfo@ups.com>', subject: 'Your package was delivered', text: `Tracking number ${UPS}. Delivered.`, date: t0 + 86_400_000 });
    const amazon = await receive({ from: 'Amazon.com <shipment-tracking@amazon.com>', subject: 'Out for delivery: "Echo Dot"', text: 'Order # 112-1234567-1234567. Track your package: TBA123456789012' });
    // An order confirmation from a shop Wren doesn't know is waiting for its shipping email: not a package yet.
    await receive({ from: 'Fern & Clay <store+111@t.shopifyemail.com>', subject: 'Order #1001 confirmed', text: 'Thank you for your purchase! Order #1001. Shipping: Standard' });

    const { packages } = (await h.call('GET', '/api/mail/packages')).body;
    expect(packages).toHaveLength(2);
    expect(packages.find((p: any) => p.merchant === 'Macy’s')).toMatchObject({ status: 'delivered', tracking: UPS, emails: 2, threadId: delivered.thread_id });
    expect(packages.find((p: any) => p.merchant === 'Amazon')).toMatchObject({ status: 'out_for_delivery', threadId: amazon.thread_id });

    // The notification leads with where the package is.
    const items = (await h.call('GET', '/api/me/notifications')).body.items;
    expect(items.find((i: any) => i.id === amazon.id).parcel).toEqual({ status: 'out_for_delivery', merchant: 'Amazon', item: 'Echo Dot' });
    // An order confirmation still waiting for its shipping email is ordinary mail.
    expect(items.find((i: any) => i.subject === 'Order #1001 confirmed').parcel).toBeNull();

    // has:package finds shipping mail, -has:package the rest.
    const search = async (q: string) => ((await h.call('GET', `/api/mail/threads?q=${encodeURIComponent(q)}`)).body.threads as any[]).map((t) => t.subject);
    expect((await search('has:package')).sort()).toEqual(['Out for delivery: "Echo Dot"', 'Your order has shipped', 'Your package was delivered']);
    expect(await search('-has:package')).toContain('Pictures');
    expect(await search('-has:package')).toContain('Order #1001 confirmed');
  });
});

describe('manage subscriptions', () => {
  it('lists list mail by sender, busiest first, and shows who you unsubscribed from', async () => {
    const list = (from: string, subject: string) =>
      receive({ from, subject, text: 'Read online', headers: ['List-Unsubscribe: <mailto:leave@lists.example?subject=unsubscribe>', 'List-Id: <weekly.lists.example>'] });
    await list('Weekly Deals <deals@shop.example>', 'Deals 1');
    await list('Weekly Deals <deals@shop.example>', 'Deals 2');
    const last = await list('Weekly Deals <Deals@shop.example>', 'Deals 3');
    await list('Book Club <club@books.example>', 'This month');
    await receive({ from: 'Kim <kim@friend.example>', subject: 'Lunch?' });

    let subs = (await h.call('GET', '/api/mail/subscriptions')).body.subscriptions;
    expect(subs.map((s: any) => [s.sender, s.recent])).toEqual([
      ['deals@shop.example', 3],
      ['club@books.example', 1],
    ]);
    expect(subs[0]).toMatchObject({ name: 'Weekly Deals', messageId: last.id, unsubscribedAt: null });

    expect((await h.call('POST', `/api/mail/messages/${last.id}/unsubscribe`)).body).toMatchObject({ method: 'email', sender: 'deals@shop.example' });
    subs = (await h.call('GET', '/api/mail/subscriptions')).body.subscriptions;
    expect(subs[0].unsubscribedAt).toBeGreaterThan(0);
  });
});

describe('push notifications', () => {
  /** The service worker, with /api/me/notifications answered by `answer` (given the account the request names). */
  const worker = (answer: (account: string | undefined) => unknown, windows: any[] = []) => {
    const handlers: Record<string, (e: any) => void> = {};
    const shown: { title: string; options: any }[] = [];
    const context = vm.createContext({
      self: {
        addEventListener: (type: string, fn: (e: any) => void) => (handlers[type] = fn),
        registration: { showNotification: async (title: string, options: any) => void shown.push({ title, options }) },
        clients: { matchAll: async () => windows, openWindow: async () => null },
        navigator: {},
        location: { origin: 'https://mail.example' },
      },
      fetch: async (_url: string, init: { headers?: Record<string, string> }) => new Response(JSON.stringify(answer(init?.headers?.['X-Wren-Account']))),
      caches: { open: async () => ({}) },
      URL,
      Response,
    });
    vm.runInContext(readFileSync(new URL('../src/web/public/sw.js', import.meta.url), 'utf8'), context);
    const fire = async (type: string, event: Record<string, unknown>) => {
      let done: Promise<unknown> = Promise.resolve();
      handlers[type]({ ...event, waitUntil: (p: Promise<unknown>) => (done = p) });
      await done;
    };
    return { shown, fire };
  };
  /** Run the service worker's push handler against a canned /api/me/notifications answer. */
  const push = async (data: unknown) => {
    const w = worker(() => data);
    await w.fire('push', {});
    return w.shown[0];
  };
  const item = { id: 9, threadId: 4, mailbox: null, from: { address: 'shipment-tracking@amazon.com', name: 'Amazon.com' }, subject: 'Out for delivery: "Echo Dot"', code: null };

  it('leads with where the package is', async () => {
    const n = await push({ total: 1, items: [{ ...item, parcel: { status: 'out_for_delivery', merchant: 'Amazon', item: 'Echo Dot' } }] });
    expect(n.title).toBe('Out for delivery · Amazon');
    expect(n.options.body).toBe('Echo Dot');
    expect(n.options.data.url).toBe('/inbox/4');
  });

  it('keeps ordinary mail as it was', async () => {
    const n = await push({ total: 1, items: [{ ...item, parcel: null }] });
    expect(n.title).toBe('Amazon.com');
  });

  it('shows each account’s new mail on its own, saying which account it’s for', async () => {
    const accounts: Record<string, unknown> = {
      '7': { total: 1, accounts: 2, account: { id: 7, address: 'ada@wren.test', name: 'Ada', path: '' }, items: [{ ...item, parcel: null, threadId: 4 }] },
      '9': { total: 2, accounts: 2, account: { id: 9, address: 'bob@wren.test', name: 'Bob', path: '/u/9' }, items: [{ ...item, parcel: null, threadId: 5, subject: 'Lunch?' }, { ...item, parcel: null, threadId: 6 }] },
    };
    const w = worker((account) => accounts[account ?? ''] ?? { total: 0, items: [] });
    await w.fire('push', { data: { json: () => ({ accounts: [7, 9] }) } });
    expect(w.shown.map((n) => [n.title, n.options.tag, n.options.data.url])).toEqual([
      ['Amazon.com', 'wren-mail-7', '/inbox/4'],
      ['2 new messages', 'wren-mail-9', '/u/9/inbox'],
    ]);
    expect(w.shown[0].options.body).toBe('Out for delivery: "Echo Dot"\nada@wren.test');
    expect(w.shown[1].options.body.split('\n')).toEqual(['Amazon.com: Lunch?', 'Amazon.com: Out for delivery: "Echo Dot"', 'bob@wren.test']);
  });

  it('opens the mail in a tab of its account', async () => {
    const tab = (url: string) => ({ url, navigate: vi.fn(async () => null), focus: vi.fn(async () => null) });
    const windows = [tab('https://mail.example/inbox'), tab('https://mail.example/u/9/starred'), tab('https://mail.example/u/12/inbox')];
    const w = worker(() => ({}), windows);
    await w.fire('notificationclick', { notification: { close: () => {}, data: { url: '/u/9/inbox/5' } } });
    expect(windows[1].navigate).toHaveBeenCalledWith('/u/9/inbox/5');
    expect(windows[1].focus).toHaveBeenCalled();
    expect(windows[0].navigate).not.toHaveBeenCalled();
    // The first account's mail goes to a tab without a /u/ prefix.
    await w.fire('notificationclick', { notification: { close: () => {}, data: { url: '/inbox/4' } } });
    expect(windows[0].navigate).toHaveBeenCalledWith('/inbox/4');
  });
});

describe('looking at older mail after the upgrade', () => {
  it('finds the packages in the last 60 days of mail, once', async () => {
    const D = 86_400_000;
    const before = (await h.call('GET', '/api/mail/packages')).body.packages.length;
    // Mail that arrived before package cards existed: never looked at (parcel NULL).
    const fedex = await receive({ from: 'Best Buy <BestBuyInfo@emailinfo.bestbuy.com>', subject: 'Your order has shipped', text: 'Order #BBY01-806123456789\nFedEx tracking number: 771234567891', date: Date.now() - 10 * D });
    const plain = await receive({ from: 'Kim <kim@friend.example>', subject: 'Photos from Saturday', text: 'Here they are!', date: Date.now() - 9 * D });
    const old = await receive({ from: 'Best Buy <BestBuyInfo@emailinfo.bestbuy.com>', subject: 'Your order has shipped', text: 'Order #BBY01-806000000001\nFedEx tracking number: 771234567892', date: Date.now() - 90 * D });
    run('UPDATE messages SET parcel = NULL WHERE id IN (?, ?, ?)', [fedex.id, plain.id, old.id]);
    run(`DELETE FROM _meta WHERE key = 'parcel_backfill'`);
    expect(nextWakeAt()).toBeLessThanOrEqual(Date.now() + 1000); // the background work comes back for it right away

    let batches = 0;
    while (await continueParcelBackfill(1)) batches++;
    expect(batches).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(get<any>('SELECT parcel FROM messages WHERE id = ?', [fedex.id]).parcel)).toMatchObject({ tracking: '771234567891', carrier: 'fedex' });
    expect(get<any>('SELECT parcel FROM messages WHERE id = ?', [plain.id]).parcel).toBe('');
    // Older than 60 days: left for when it's opened.
    expect(get<any>('SELECT parcel FROM messages WHERE id = ?', [old.id]).parcel).toBeNull();
    expect(getMeta('parcel_backfill')).toBe('done');
    expect(await continueParcelBackfill()).toBe(false);

    const packages = (await h.call('GET', '/api/mail/packages')).body.packages;
    expect(packages).toHaveLength(before + 1);
    expect(packages.find((p: any) => p.tracking === '771234567891')).toMatchObject({ merchant: 'Best Buy', threadId: fedex.thread_id });
  });
});
