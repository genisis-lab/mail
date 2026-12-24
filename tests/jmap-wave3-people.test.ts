import { beforeAll, describe, expect, it } from 'vitest';
import { all, get, run } from '../src/server/db/index';
import { ingest } from '../src/server/mail/ingest';
import { purgeMessages } from '../src/server/mail/store';
import { sha256 } from '../src/server/lib/crypto';
import { createUser } from '../src/server/services/users';
import { harness } from './harness';

/** The web's contacts, groups, saved searches, aliases, subscriptions and packages, over JMAP. */
const h = harness();
const PW = 'a very long password';
const WREN = 'https://github.com/genisis-lab/mail/jmap';
const CONTACTS = 'urn:ietf:params:jmap:contacts';
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', CONTACTS, WREN];
let userId: number;
let account: string;
let key: string;
let shared: string;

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
  await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': true, 'aliases.selfService': true });
  key = (await h.call('POST', '/api/account/api-keys', { name: 'Mac', scope: 'mail' })).body.key;
  purgeMessages(all<{ id: number }>('SELECT id FROM messages').map((r) => r.id));
  const bob = await createUser({ email: 'bob@wren.test', name: 'Bob', password: PW });
  const created = await h.call('POST', '/api/admin/shared-mailboxes', { address: 'support@wren.test', name: 'Support', members: [{ userId, canSend: true }, { userId: bob, canSend: false }] });
  shared = `u${created.body.mailbox.id}`;
});

describe('the session', () => {
  it('lists the features on the personal account only', async () => {
    const s = (await (await h.app.request('/jmap/session', { headers: { Authorization: `Bearer ${key}` } })).json()) as any;
    const personal = s.accounts[account].accountCapabilities[WREN].features as string[];
    for (const f of ['contacts', 'packages', 'subscriptions', 'aliases', 'savedSearches']) {
      expect(personal).toContain(f);
      expect(s.accounts[shared].accountCapabilities[WREN].features).not.toContain(f);
    }
  });
});

describe('ContactCard/set', () => {
  let id: string;
  it('creates, changes and removes a contact, with the web’s duplicate rule', async () => {
    const [, c] = await call('ContactCard/set', {
      create: { a: { name: { full: 'Ada Lovelace' }, emails: { e1: { address: 'Ada@Example.com' } }, phones: { p1: { number: '555 0100' } }, organizations: { o1: { name: 'Analytical' } }, notes: { n1: { note: 'Friend' } } } },
    }, account);
    id = c.created.a.id;
    expect(id).toMatch(/^K\d+C\d+$/);
    expect(c.created.a).toMatchObject({ addressBookIds: { contacts: true }, emails: { e1: { address: 'ada@example.com' } } });
    expect(get<any>('SELECT * FROM contacts WHERE email = ?', ['ada@example.com'])).toMatchObject({ name: 'Ada Lovelace', phone: '555 0100', company: 'Analytical', notes: 'Friend', saved: 1 });
    // Creating the same address again updates that contact.
    const [, again] = await call('ContactCard/set', { create: { b: { name: { full: 'Ada L' }, emails: { e1: { address: 'ada@example.com' } } } } });
    expect(again.created.b.id).toBe(id);
    expect(get<any>('SELECT COUNT(*) AS n FROM contacts WHERE email = ?', ['ada@example.com']).n).toBe(1);
    const [, u] = await call('ContactCard/set', { update: { [id]: { 'name/full': 'Ada King', 'phones/p1/number': '555 0199' } }, ifInState: again.newState });
    expect(u.updated).toEqual({ [id]: null });
    expect(get<any>('SELECT name, phone FROM contacts WHERE email = ?', ['ada@example.com'])).toEqual({ name: 'Ada King', phone: '555 0199' });
    const [, g] = await call('ContactCard/get', { ids: [id] });
    expect(g.list[0].name.full).toBe('Ada King');
  });

  it('refuses bad input, other books, recent people, a stale state and a taken address', async () => {
    const [, r] = await call('ContactCard/set', {
      create: {
        noEmail: { name: { full: 'x' } },
        badEmail: { emails: { e1: { address: 'nope' } } },
        book: { emails: { e1: { address: 'z@example.com' } }, addressBookIds: { recent: true } },
        two: { emails: { e1: { address: 'a@example.com' }, e2: { address: 'b@example.com' } } },
      },
    });
    for (const k of ['noEmail', 'badEmail', 'book', 'two']) expect(r.notCreated[k].type).toBe('invalidProperties');
    expect(r.notCreated.badEmail.description).toMatch(/^email:/);
    // A person I've only written to.
    run(`INSERT INTO contacts (user_id, email, name, saved, created_at) VALUES (?, 'recent@example.com', 'Rec', 0, ?)`, [userId, 1234]);
    const rid = `K${get<any>(`SELECT id FROM contacts WHERE email = 'recent@example.com'`).id}C1234`;
    const [, f] = await call('ContactCard/set', { update: { [rid]: { notes: { n1: { note: 'x' } } } }, destroy: [rid, 'K999C1'] });
    expect(f.notUpdated[rid].type).toBe('forbidden');
    expect(f.notDestroyed[rid].type).toBe('forbidden');
    expect(f.notDestroyed['K999C1'].type).toBe('notFound');
    const [, t] = await call('ContactCard/set', { create: { x: { emails: { e1: { address: 'taken@example.com' } } } } });
    const [, dup] = await call('ContactCard/set', { update: { [t.created.x.id]: { 'emails/e1/address': 'ada@example.com' } } });
    expect(Object.values<any>(dup.notUpdated)[0].description).toMatch(/already have a contact/);
    expect((await call('ContactCard/set', { ifInState: 'old', create: {} }))[0]).toBe('error');
    const [, d] = await call('ContactCard/set', { destroy: [t.created.x.id] });
    expect(d.destroyed).toEqual([t.created.x.id]);
  });

  it('needs the contacts capability and a personal account', async () => {
    expect((await call('ContactCard/set', { create: {} }, account, [USING[0], WREN]))[1].type).toBe('unknownMethod');
    expect((await call('ContactCard/set', { create: {} }, shared))[1].type).toMatch(/accountNotFound|accountNotSupportedByMethod/);
  });
});

describe('ContactCard/import and /export', () => {
  const vcf = ['BEGIN:VCARD', 'VERSION:3.0', 'FN:Grace Hopper', 'EMAIL:grace@example.com', 'TEL:555 0111', 'ORG:Navy', 'END:VCARD', 'BEGIN:VCARD', 'FN:Nobody', 'END:VCARD', ''].join('\r\n');
  it('imports a vCard and exports the saved contacts', async () => {
    const [, i] = await call('ContactCard/import', { vcard: vcf });
    expect(i).toEqual({ accountId: account, added: 1, updated: 0, skipped: 0 });
    expect((await call('ContactCard/import', { vcard: vcf }))[1]).toMatchObject({ added: 0, updated: 1 });
    const [, e] = await call('ContactCard/export', {});
    expect(e.vcard).toContain('FN:Grace Hopper');
    expect(e.vcard).toContain('EMAIL;TYPE=INTERNET:grace@example.com');
  });
  it('refuses an empty file, and needs Wren’s capability', async () => {
    expect((await call('ContactCard/import', { vcard: 'BEGIN:VCARD\r\nFN:x\r\nEND:VCARD' }))[1].type).toBe('invalidArguments');
    expect((await call('ContactCard/import', {}))[1].type).toBe('invalidArguments');
    expect((await call('ContactCard/export', {}, account, [USING[0], CONTACTS]))[1].type).toBe('unknownMethod');
  });
});

describe('ContactGroup', () => {
  it('creates a group from contact ids, changes it and removes it', async () => {
    const grace = get<any>(`SELECT id, created_at FROM contacts WHERE email = 'grace@example.com'`);
    const gid = `K${grace.id}C${grace.created_at}`;
    const [, c] = await call('ContactGroup/set', { create: { g: { name: 'Pioneers', contactIds: [gid] } } });
    const id = c.created.g.id;
    expect(c.created.g).toMatchObject({ name: 'Pioneers', contactIds: [gid], members: [{ address: 'grace@example.com', name: 'Grace Hopper' }] });
    expect((await call('ContactGroup/get', { ids: null }))[1]).toMatchObject({ list: [{ id, name: 'Pioneers' }], state: c.newState });
    const [, u] = await call('ContactGroup/set', { update: { [id]: { name: 'Computing' } } });
    expect(u.updated).toEqual({ [id]: null });
    expect(get<any>('SELECT COUNT(*) AS n FROM contact_group_members WHERE group_id = ?', [Number(id)]).n).toBe(1);
    const [, byMembers] = await call('ContactGroup/set', { update: { [id]: { members: [{ address: 'x@example.com' }] } } });
    expect(byMembers.updated).toEqual({ [id]: null });
    const [, d] = await call('ContactGroup/set', { destroy: [id, '999'] });
    expect(d.destroyed).toEqual([id]);
    expect(d.notDestroyed['999'].type).toBe('notFound');
  });
  it('refuses a duplicate name, an unknown contact, and no members', async () => {
    await call('ContactGroup/set', { create: { a: { name: 'Team', members: [{ address: 'a@example.com' }] } } });
    const [, r] = await call('ContactGroup/set', { create: { dup: { name: 'Team', members: [{ address: 'b@example.com' }] }, unknown: { name: 'X', contactIds: ['K999C1'] }, none: { name: 'Y', contactIds: [] } } });
    expect(r.notCreated.dup.description).toBe('You already have a group with that name');
    for (const k of ['dup', 'unknown', 'none']) expect(r.notCreated[k].type).toBe('invalidProperties');
  });
  it('needs Wren’s capability and a personal account', async () => {
    expect((await call('ContactGroup/get', { ids: null }, account, [USING[0], CONTACTS]))[1].type).toBe('unknownMethod');
    expect((await call('ContactGroup/get', { ids: null }, shared))[1].type).toBe('accountNotSupportedByMethod');
  });
});

describe('SavedSearch', () => {
  it('creates, renames, reorders and removes', async () => {
    const [, c] = await call('SavedSearch/set', { create: { a: { name: ' Invoices ', query: 'from:billing' }, b: { name: 'Trips', query: 'label:travel' } } });
    expect(c.created.a).toMatchObject({ name: 'Invoices', query: 'from:billing', position: 0 });
    const id = c.created.a.id;
    const [, g] = await call('SavedSearch/get', { ids: null });
    expect(g.list.map((s: any) => s.name)).toEqual(['Invoices', 'Trips']);
    expect(g.state).toBe(c.newState);
    const [, u] = await call('SavedSearch/set', { update: { [id]: { name: 'Bills', position: 5 } } });
    expect(u.updated).toEqual({ [id]: null });
    expect(get<any>('SELECT name, position FROM saved_searches WHERE id = ?', [Number(id)])).toEqual({ name: 'Bills', position: 5 });
    const [, d] = await call('SavedSearch/set', { destroy: [id] });
    expect(d.destroyed).toEqual([id]);
  });
  it('refuses a repeat, bad input, other properties and a full list', async () => {
    const [, r] = await call('SavedSearch/set', { create: { dup: { name: 'Again', query: 'label:travel' }, empty: { name: '', query: 'x' }, extra: { name: 'n', query: 'q', position: 3 } } });
    expect(r.notCreated.dup.description).toBe('This search is already saved');
    expect(r.notCreated.empty.type).toBe('invalidProperties');
    expect(r.notCreated.extra.type).toBe('invalidProperties');
    for (let i = 0; i < 50; i++) run(`INSERT OR IGNORE INTO saved_searches (user_id, name, query, position, created_at) VALUES (?, 'f', ?, 9, 1)`, [userId, `fill${i}`]);
    const [, q] = await call('SavedSearch/set', { create: { over: { name: 'More', query: 'one more' } } });
    expect(q.notCreated.over.type).toBe('overQuota');
    run(`DELETE FROM saved_searches WHERE name = 'f'`);
  });
  it('needs Wren’s capability and a personal account', async () => {
    expect((await call('SavedSearch/get', { ids: null }, account, [USING[0], CONTACTS]))[1].type).toBe('unknownMethod');
    expect((await call('SavedSearch/get', { ids: null }, shared))[1].type).toBe('accountNotSupportedByMethod');
  });
});

describe('Alias', () => {
  it('lists my address and the form’s domains and limits', async () => {
    const [, g] = await call('Alias/get', { ids: null });
    expect(g.list[0]).toMatchObject({ address: 'admin@wren.test', kind: 'mailbox', enabled: true, throwaway: false });
    expect(g.domains).toEqual(['wren.test']);
    expect(g.policy).toMatchObject({ enabled: true, domain: 'wren.test', throwaway: { enabled: true } });
  });
  it('makes an alias and a sign-up address, turns one off and removes them', async () => {
    const [, c] = await call('Alias/set', { create: { a: { localPart: 'Hello.Me', name: 'Me' }, s: { throwaway: true, label: 'Shop', description: 'for the shop' } } });
    expect(c.created.a).toMatchObject({ address: 'hello.me@wren.test', kind: 'alias', own: true, enabled: true, throwaway: false });
    expect(c.created.s.address).toMatch(/^shop\.[a-z0-9]{4}@wren\.test$/);
    expect(c.created.s).toMatchObject({ throwaway: true, description: 'for the shop' });
    expect(get<any>(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'account.alias_created'`).n).toBeGreaterThanOrEqual(2);
    const a = c.created.a.id;
    const [, u] = await call('Alias/set', { update: { [a]: { enabled: false, description: 'off' } } });
    expect(u.updated).toEqual({ [a]: null });
    expect(get<any>('SELECT enabled, description FROM addresses WHERE id = ?', [Number(a)])).toEqual({ enabled: 0, description: 'off' });
    const [, d] = await call('Alias/set', { destroy: [a, c.created.s.id] });
    expect(d.destroyed).toEqual([a, c.created.s.id]);
  });
  it('refuses a reserved address, a taken one, my mailbox and a changed kind', async () => {
    const [, r] = await call('Alias/set', { create: { res: { localPart: 'admin' }, bad: { localPart: 'a..b' }, taken: { localPart: 'support' }, ex: { localPart: 'fine', kind: 'mailbox' } } });
    expect(r.notCreated.res.description).toBe('That address is reserved');
    for (const k of ['res', 'bad', 'taken', 'ex']) expect(r.notCreated[k].type).toBe('invalidProperties');
    const mailbox = (await call('Alias/get', { ids: null }))[1].list[0].id;
    const [, u] = await call('Alias/set', { update: { [mailbox]: { enabled: false } }, destroy: [mailbox] });
    expect(u.notUpdated[mailbox].type).toBe('notFound');
    expect(u.notDestroyed[mailbox].type).toBe('notFound');
  });
  it('refuses over the limit, and when the administrator manages aliases', async () => {
    await h.call('PUT', '/api/admin/settings', { 'aliases.maxPerUser': 1 });
    await call('Alias/set', { create: { one: { localPart: 'one' } } });
    const [, o] = await call('Alias/set', { create: { two: { localPart: 'two' } } });
    expect(o.notCreated.two.type).toBe('overQuota');
    await h.call('PUT', '/api/admin/settings', { 'aliases.selfService': false });
    const [, f] = await call('Alias/set', { create: { three: { localPart: 'three' } } });
    expect(f.notCreated.three).toMatchObject({ type: 'forbidden', description: 'Your administrator manages aliases' });
  });
  it('needs Wren’s capability and a personal account', async () => {
    expect((await call('Alias/get', { ids: null }, account, [USING[0], CONTACTS]))[1].type).toBe('unknownMethod');
    expect((await call('Alias/set', { create: {} }, shared))[1].type).toBe('accountNotSupportedByMethod');
  });
});

async function deliver(subject: string, extra: string) {
  const mime = `From: News <news@list.example>\r\nTo: admin@wren.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, '')}@list.example>\r\nDate: ${new Date().toUTCString()}\r\n${extra}\r\n\r\nHello\r\n`;
  await ingest(Buffer.from(mime) as any, { rcptTo: ['admin@wren.test'], source: 'test' });
  return get<any>('SELECT * FROM messages WHERE subject = ? ORDER BY id DESC', [subject])!;
}

describe('Subscription/get', () => {
  it('lists the senders of list mail with the newest email', async () => {
    const m = await deliver('Weekly news', 'List-Unsubscribe: <mailto:unsub@list.example>');
    const [, g] = await call('Subscription/get', { ids: null });
    expect(g.list).toEqual([expect.objectContaining({ id: 'news@list.example', sender: 'news@list.example', name: 'News', total: 1, emailId: expect.stringMatching(new RegExp(`^M${m.id}T`)), unsubscribedAt: null, lastAt: expect.stringMatching(/Z$/) })]);
    expect((await call('Subscription/get', { ids: ['NEWS@list.example', 'x@y.z'] }))[1]).toMatchObject({ list: [{ id: 'news@list.example' }], notFound: ['x@y.z'] });
    expect(g.state).toBe((await call('Subscription/get', { ids: null }))[1].state);
  });
  it('needs Wren’s capability and a personal account', async () => {
    expect((await call('Subscription/get', { ids: null }, account, [USING[0], CONTACTS]))[1].type).toBe('unknownMethod');
    expect((await call('Subscription/get', { ids: null }, shared))[1].type).toBe('accountNotSupportedByMethod');
  });
});

describe('Package/get', () => {
  it('lists a package with JMAP email and thread ids', async () => {
    const m = await deliver('Your order shipped', '');
    run('UPDATE messages SET parcel = ? WHERE id = ?', [JSON.stringify({ status: 'in_transit', tracking: '1Z999AA10123456784', carrier: 'UPS', merchant: 'Shop', site: 'shop.example' }), m.id]);
    const [, g] = await call('Package/get', { ids: null });
    expect(g.list).toHaveLength(1);
    expect(g.list[0]).toMatchObject({ emailId: expect.stringMatching(new RegExp(`^M${m.id}T${m.thread_id}C`)), threadId: expect.stringMatching(new RegExp(`^T${m.thread_id}C`)), status: 'in_transit', tracking: '1Z999AA10123456784', merchant: 'Shop', statusAt: expect.stringMatching(/Z$/), emails: 1 });
    expect(g.list[0].id).toBe(g.list[0].emailId);
    expect((await call('Package/get', { ids: [g.list[0].id, 'M1T1C1'], properties: ['status'] }))[1]).toMatchObject({ list: [{ id: g.list[0].id, status: 'in_transit' }], notFound: ['M1T1C1'] });
    void sha256;
  });
  it('needs Wren’s capability and a personal account', async () => {
    expect((await call('Package/get', { ids: null }, account, [USING[0], CONTACTS]))[1].type).toBe('unknownMethod');
    expect((await call('Package/get', { ids: null }, shared))[1].type).toBe('accountNotSupportedByMethod');
  });
});
