import { beforeAll, describe, expect, it } from 'vitest';
import { all, get } from '../src/server/db/index';


import { harness } from './harness';

const h = harness();
const PW = 'a very long password';
const WREN = 'https://github.com/genisis-lab/mail/jmap';
const CORE = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'];
const USING = [...CORE, WREN];
let account: string;
let key: string;
let shared: string;
let userId: number;

async function raw(k: string, calls: [string, Record<string, unknown>, string][], using = USING) {
  const res = await h.app.request('/jmap/api', { method: 'POST', headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ using, methodCalls: calls }) });
  return ((await res.json()) as any).methodResponses as [string, any, string][];
}
async function call(name: string, args: Record<string, unknown>, acc = account, using = USING) {
  return (await raw(key, [[name, { accountId: acc, ...args }, 'c']], using))[0];
}

beforeAll(async () => {
  await h.setup();
  await h.login('admin@wren.test', PW, 'admin');
  userId = get<{ id: number }>(`SELECT id FROM users WHERE email = 'admin@wren.test'`)!.id;
  account = `u${userId}`;
  await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': true });
  await h.call('POST', '/api/admin/providers', { name: 'Log', type: 'log', isDefault: true, config: {} });
  key = (await h.call('POST', '/api/account/api-keys', { name: 'Mac', scope: 'mail' })).body.key;
  const created = await h.call('POST', '/api/admin/shared-mailboxes', { address: 'support@wren.test', name: 'Support', members: [{ userId, canSend: true }] });
  shared = `u${created.body.mailbox.id}`;
});

const FORWARD = 'Filters that forward mail are changed on Wren on the web';
const mailbox = (label: any) => `L${label.id}C${label.created_at}`;

describe('Filter', () => {
  let id: string;

  it('lists, adds, changes and removes filters, as the web does', async () => {
    const label = (await h.call('POST', '/api/labels', { name: 'Receipts' })).body;
    const row = get<any>(`SELECT id, created_at FROM labels WHERE name = 'Receipts'`)!;
    void label;
    const [, c] = await call('Filter/set', { create: { a: { name: 'Receipts', criteria: { from: 'shop@example.com' }, actions: { skipInbox: true, markRead: true, labelId: mailbox(row) } } } });
    id = c.created.a.id;
    expect(c.created.a).toMatchObject({ name: 'Receipts', enabled: true, canEdit: true, actions: { skipInbox: true, labelId: mailbox(row) } });
    // The web sees the same filter, with the label's own number.
    const web = await h.call('GET', '/api/filters');
    expect(web.body.filters).toEqual([{ id: Number(id), name: 'Receipts', enabled: true, criteria: { from: 'shop@example.com' }, actions: { skipInbox: true, markRead: true, labelId: row.id } }]);

    const [, g] = await call('Filter/get', { ids: null, properties: ['name', 'canEdit'] });
    expect(g.list).toEqual([{ id, name: 'Receipts', canEdit: true }]);
    expect((await call('Filter/get', { ids: ['77'] }))[1].notFound).toEqual(['77']);

    const [, u] = await call('Filter/set', { ifInState: g.state, update: { [id]: { enabled: false, 'actions/star': true, 'criteria/subject': 'order' } } });
    expect(u.updated).toEqual({ [id]: null });
    expect((await call('Filter/get', { ids: [id] }))[1].list[0]).toMatchObject({ enabled: false, actions: { star: true, skipInbox: true }, criteria: { from: 'shop@example.com', subject: 'order' } });
    expect((await call('Filter/set', { ifInState: 'old', destroy: [id] }))[1].type).toBe('stateMismatch');

    const [, d] = await call('Filter/set', { destroy: [id, '5000'] });
    expect(d.destroyed).toEqual([id]);
    expect(d.notDestroyed['5000'].type).toBe('notFound');
  });

  it('uses the web’s checks', async () => {
    const [, c] = await call('Filter/set', {
      create: {
        empty: { name: 'x', criteria: {}, actions: { star: true } },
        label: { criteria: { from: 'a@b.c' }, actions: { labelId: 'L999C1' } },
        extra: { criteria: { from: 'a@b.c' }, actions: {}, position: 1 },
        long: { criteria: { from: 'x'.repeat(501) }, actions: {} },
      },
    });
    expect(c.notCreated.empty).toMatchObject({ type: 'invalidProperties', description: 'Add at least one condition' });
    expect(c.notCreated.label).toMatchObject({ type: 'invalidProperties', description: 'Unknown label' });
    expect(c.notCreated.extra.type).toBe('invalidProperties');
    expect(c.notCreated.long.type).toBe('invalidProperties');
  });

  it('shows filters that forward mail, and never makes or changes them', async () => {
    const [, c] = await call('Filter/set', { create: { f: { criteria: { from: 'boss@example.com' }, actions: { forwardTo: 'me@elsewhere.example' } } } });
    expect(c.notCreated.f).toMatchObject({ type: 'forbidden', description: FORWARD });
    expect(all('SELECT 1 FROM filters')).toEqual([]);
    // One made on the web.
    const web = await h.call('POST', '/api/filters', { name: 'Forward', criteria: { from: 'boss@example.com' }, actions: { forwardTo: 'me@elsewhere.example' } });
    const fid = String(web.body.id);
    const [, g] = await call('Filter/get', { ids: [fid] });
    expect(g.list[0]).toMatchObject({ id: fid, canEdit: false, actions: { forwardTo: 'me@elsewhere.example' } });
    const [, u] = await call('Filter/set', { update: { [fid]: { enabled: false } }, destroy: [fid] });
    expect(u.notUpdated[fid]).toMatchObject({ type: 'forbidden', description: FORWARD });
    expect(u.notDestroyed[fid].type).toBe('forbidden');
    expect(get<any>('SELECT enabled FROM filters WHERE id = ?', [Number(fid)])).toEqual({ enabled: 1 });
    // A filter that doesn't forward can't be turned into one.
    const plain = String((await call('Filter/set', { create: { p: { criteria: { from: 'a@b.c' }, actions: { star: true } } } }))[1].created.p.id);
    const [, t] = await call('Filter/set', { update: { [plain]: { 'actions/forwardTo': 'me@elsewhere.example' } } });
    expect(t.notUpdated[plain].type).toBe('forbidden');
    expect(JSON.parse(get<any>('SELECT actions FROM filters WHERE id = ?', [Number(plain)])!.actions)).toEqual({ star: true });
  });

  it('needs Wren’s capability and the person’s own account', async () => {
    expect((await call('Filter/get', { ids: null }, account, CORE))[1].type).toBe('unknownMethod');
    expect((await call('Filter/set', { destroy: ['1'] }, account, CORE))[1].type).toBe('unknownMethod');
    expect((await call('Filter/get', { ids: null }, shared))[1].type).toBe('accountNotSupportedByMethod');
  });
});

describe('BlockedSender', () => {
  it('lists, blocks and unblocks, as the web does', async () => {
    const [, c] = await call('BlockedSender/set', { create: { a: { pattern: '  Spammer@Example.com ' }, b: { pattern: '@bad.example' } } });
    expect(c.created.a).toMatchObject({ pattern: 'spammer@example.com' });
    expect(c.created.a.createdAt).toMatch(/Z$/);
    const web = await h.call('GET', '/api/blocked');
    expect(web.body.blocked.map((b: any) => b.pattern).sort()).toEqual(['@bad.example', 'spammer@example.com']);
    // Blocking again keeps the one row.
    expect((await call('BlockedSender/set', { create: { again: { pattern: 'spammer@example.com' } } }))[1].created.again.id).toBe(c.created.a.id);
    expect(all('SELECT 1 FROM blocked_senders')).toHaveLength(2);

    const [, g] = await call('BlockedSender/get', { ids: [c.created.a.id, '404'], properties: ['pattern'] });
    expect(g.list).toEqual([{ id: c.created.a.id, pattern: 'spammer@example.com' }]);
    expect(g.notFound).toEqual(['404']);
    const [, d] = await call('BlockedSender/set', { destroy: [c.created.a.id, '404'] });
    expect(d.destroyed).toEqual([c.created.a.id]);
    expect(d.notDestroyed['404'].type).toBe('notFound');
  });

  it('refuses what the web refuses, and needs Wren’s capability', async () => {
    const [, c] = await call('BlockedSender/set', { create: { short: { pattern: 'x' }, long: { pattern: 'x'.repeat(255) }, none: {} } });
    for (const k of ['short', 'long', 'none']) expect(c.notCreated[k].type).toBe('invalidProperties');
    expect((await call('BlockedSender/get', { ids: null }, account, CORE))[1].type).toBe('unknownMethod');
    expect((await call('BlockedSender/set', { create: {} }, shared))[1].type).toBe('accountNotSupportedByMethod');
  });
});
