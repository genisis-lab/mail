import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { all, get, run } from '../src/server/db/index';
import { config } from '../src/server/config';
import { ingest } from '../src/server/mail/ingest';
import { buildMime } from '../src/server/mail/compose';
import { purgeMessages } from '../src/server/mail/store';
import { applyThreadAction } from '../src/server/mail/threads';
import { closeStreams } from '../src/server/jmap/push';
import { harness } from './harness';

const h = harness();
const WREN = 'https://github.com/genisis-lab/mail/jmap';
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'];
const USING_WREN = [...USING, WREN];
// A 1×1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==', 'base64');
let userId: number;
let account: string;
let appPassword: string;

const auth = () => ({ Authorization: `Basic ${Buffer.from(`admin@wren.test:${appPassword}`).toString('base64')}` });

async function jmap(methodCalls: [string, Record<string, unknown>, string][], using = USING_WREN) {
  const res = await h.app.request('/jmap/api', { method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ using, methodCalls }) });
  return (((await res.json()) as any).methodResponses ?? []) as [string, any, string][];
}
async function call(name: string, args: Record<string, unknown>, using = USING_WREN) {
  const r = (await jmap([[name, { accountId: account, ...args }, 'c']], using))[0];
  if (r[0] === 'error') throw new Error(`${name}: ${JSON.stringify(r[1])}`);
  return r[1];
}
const session = async () => (await (await h.app.request('/jmap/session', { headers: auth() })).json()) as any;

let n = 0;
/** Mail from outside; the row comes back with its JMAP email id. */
async function receive(opts: { subject: string; from?: string; html?: string; text?: string; headers?: string[] }) {
  const id = `<mac${++n}.${Date.now()}@ext.example>`;
  const body = opts.html ? ['Content-Type: text/html; charset=utf-8', '', opts.html] : ['Content-Type: text/plain; charset=utf-8', '', opts.text ?? 'Hello'];
  const raw = [`From: ${opts.from ?? 'Grace Hopper <grace@example.com>'}`, 'To: admin@wren.test', `Subject: ${opts.subject}`, `Message-ID: ${id}`, ...(opts.headers ?? []), `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0', ...body, ''].join('\r\n');
  await ingest(Buffer.from(raw), { rcptTo: ['admin@wren.test'], source: 'test' });
  const row = get<any>('SELECT * FROM messages WHERE message_id = ?', [id.slice(1, -1)])!;
  const t = get<any>('SELECT created_at FROM threads WHERE id = ?', [row.thread_id])!;
  return { row, jid: `M${row.id}T${row.thread_id}C${t.created_at}` };
}
const getEmail = async (jid: string, properties: string[]) => (await call('Email/get', { ids: [jid], properties })).list[0];

beforeAll(async () => {
  await h.setup();
  await h.login('admin@wren.test', 'a very long password', 'admin');
  userId = get<{ id: number }>(`SELECT id FROM users WHERE email = 'admin@wren.test'`)!.id;
  account = `u${userId}`;
  purgeMessages(all<{ id: number }>('SELECT id FROM messages').map((r) => r.id));
  await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': true });
  appPassword = (await h.call('POST', '/api/account/api-keys', { name: 'Mac', scope: 'mail' })).body.key;
});
afterEach(() => {
  config.imageProxy = true;
});
afterAll(() => closeStreams());

describe('session', () => {
  it('lists features, with images only while the proxy is on and personal-only ones kept out of shared mailboxes', async () => {
    const s = await session();
    expect(s.capabilities[WREN].avatarUrl).toMatch(/\/jmap\/avatar\/\{accountId\}\/\{address\}$/);
    const personal = s.accounts[account].accountCapabilities[WREN].features as string[];
    expect(personal).toEqual(expect.arrayContaining(['images', 'avatars', 'categories', 'labelColors', 'threadActions', 'safety', 'codes', 'privateLinks', 'nudges', 'report', 'sendNow', 'retry', 'savedReplies', 'settings', 'vacationContactsOnly']));
    config.imageProxy = false;
    expect((await session()).accounts[account].accountCapabilities[WREN].features).not.toContain('images');

    h.as('admin');
    const created = await h.call('POST', '/api/admin/shared-mailboxes', { address: 'team@wren.test', name: 'Team', members: [{ userId, canSend: true }] });
    config.imageProxy = true;
    const shared = (await session()).accounts[`u${created.body.mailbox.id}`].accountCapabilities[WREN];
    expect(shared.features).toContain('images');
    expect(shared.features).toContain('safety');
    expect(personal).toContain('searchFilters');
    expect(shared.features).toContain('searchFilters');
    for (const f of ['savedReplies', 'settings', 'vacationContactsOnly']) expect(shared.features).not.toContain(f);
  });
});

describe('Email properties', () => {
  it('are refused without the Wren capability', async () => {
    const { jid } = await receive({ subject: 'No cap' });
    const r = (await jmap([['Email/get', { accountId: account, ids: [jid], properties: ['category'] }, 'c']], USING))[0];
    expect(r[0]).toBe('error');
  });

  it('show category, mute, follow-up, code, auth, spam score, delivered-to', async () => {
    const { row, jid } = await receive({ subject: 'Your code', text: 'Your verification code is 482913' });
    const e = await getEmail(jid, ['category', 'muted', 'followUpAt', 'nudged', 'code', 'spoofWarning', 'authResults', 'spamScore', 'deliveredTo', 'sentBy', 'privateLink', 'images']);
    expect(e).toMatchObject({ category: 'primary', muted: false, followUpAt: null, nudged: false, spoofWarning: false, sentBy: null, privateLink: null, images: null });
    expect(e.code).toBe(row.otp ?? null);

    run(`UPDATE messages SET otp = '482913', auth_results = ?, spam_score = 2.5, delivered_to = 'admin@wren.test' WHERE id = ?`, [JSON.stringify({ spf: 'pass', dkim: 'fail' }), row.id]);
    run('UPDATE threads SET muted = 1, follow_up_at = ? WHERE id = ?', [Date.UTC(2030, 0, 2, 3, 4, 5), row.thread_id]);
    const f = await getEmail(jid, ['code', 'authResults', 'spamScore', 'deliveredTo', 'muted', 'followUpAt']);
    expect(f).toMatchObject({ code: '482913', authResults: { spf: 'pass', dkim: 'fail' }, spamScore: 2.5, deliveredTo: 'admin@wren.test', muted: true, followUpAt: '2030-01-02T03:04:05Z' });
  });

  it('repairs old false codes even when a Mac only requests the inbox properties', async () => {
    const { row, jid } = await receive({ subject: 'Order confirmation', html: '<p>Order number 812345</p>' });
    run("UPDATE messages SET otp = '812345' WHERE id = ?", [row.id]);
    expect((await getEmail(jid, ['subject', 'preview', 'code'])).code).toBeNull();
    expect(get<{ otp: string | null }>('SELECT otp FROM messages WHERE id = ?', [row.id])?.otp).toBeNull();
  });

  it('flag mail that claims to be from this server and failed every check', async () => {
    const { row, jid } = await receive({ subject: 'Spoof', from: 'Boss <boss@wren.test>' });
    run(`UPDATE messages SET auth_results = ?, source = 'smtp' WHERE id = ?`, [JSON.stringify({ spf: 'fail', dkim: 'fail' }), row.id]);
    expect((await getEmail(jid, ['spoofWarning'])).spoofWarning).toBe(true);
  });

  it('give remote pictures by their absolute proxied address, only while the proxy is on', async () => {
    const { jid } = await receive({ subject: 'Pictures', html: '<p>Hi</p><img src="https://cdn.example.com/a.png">' });
    const e = await getEmail(jid, ['images']);
    const url = 'https://cdn.example.com/a.png';
    expect(Object.keys(e.images)).toEqual([url]);
    expect(e.images[url]).toMatch(new RegExp(`^${config.publicUrl.replace(/\/+$/, '')}/api/img/[^?]+\\?u=${encodeURIComponent(url)}$`));
    config.imageProxy = false;
    expect((await getEmail(jid, ['images'])).images).toBeNull();
  });

  it('show the private link of a message', async () => {
    const { row, jid } = await receive({ subject: 'Private' });
    run('INSERT INTO private_links (user_id, message_id, days, expires_at, created_at) VALUES (?, ?, 7, ?, ?)', [userId, row.id, Date.UTC(2031, 5, 1), Date.now()]);
    expect((await getEmail(jid, ['privateLink'])).privateLink).toEqual({ days: 7, expiresAt: '2031-06-01T00:00:00Z' });
  });

  it('show who in a shared mailbox sent a message', async () => {
    const { row, jid } = await receive({ subject: 'Team' });
    run(`UPDATE messages SET direction = 'out', sent_by = ? WHERE id = ?`, [userId, row.id]);
    // Sent by the mailbox's own owner: not a teammate.
    expect((await getEmail(jid, ['sentBy'])).sentBy).toBeNull();
    const other = get<{ id: number }>(`SELECT id FROM users WHERE id <> ? LIMIT 1`, [userId]);
    if (other) {
      run('UPDATE messages SET sent_by = ? WHERE id = ?', [other.id, row.id]);
      const u = get<any>('SELECT name, email FROM users WHERE id = ?', [other.id])!;
      expect((await getEmail(jid, ['sentBy'])).sentBy).toEqual({ name: u.name ?? '', email: u.email });
    }
  });
});

describe('Email/query conditions', () => {
  it('applies the same search filters as webmail, including percent, underscore, phrases and exclusions', async () => {
    const a = await receive({ subject: 'Navy blue jacket' });
    const b = await receive({ subject: 'Navy and blue jacket' });
    for (const [mail, suffix, parcel] of [[a, '%_', '{"status":"shipped"}'], [b, 'XY', '{"weak":true}']] as const) {
      run("UPDATE messages SET delivered_to = ?, parcel = ?, category = 'updates' WHERE id = ?", ['store' + suffix + '@wren.test', parcel, mail.row.id]);
      run("INSERT INTO attachments (user_id, message_id, filename, content_type, size, blob, created_at) VALUES (?, ?, ?, 'text/plain', 1, 'fake', ?)",
        [userId, mail.row.id, 'Invoice ' + suffix + '.txt', Date.now()]);
    }
    for (const [q, filter] of [
      ['filename:"invoice %_"', { filename: 'invoice %_' }],
      ['deliveredto:store%_', { deliveredTo: 'store%_' }],
      ['has:package category:updates', { hasPackage: true, category: 'updates' }],
      ['"Navy blue"', { phrase: 'Navy blue' }],
      ['subject:jacket -has:package', { subject: 'jacket', hasPackage: false }],
      ['subject:jacket -filename:%_', { operator: 'AND', conditions: [{ subject: 'jacket' }, { operator: 'NOT', conditions: [{ filename: '%_' }] }] }],
    ] as const) {
      const ids = (await call('Email/query', { filter })).ids;
      const web = await h.call('GET', '/api/mail/threads?q=' + encodeURIComponent(q));
      const expected = q.startsWith('subject:') ? b : a;
      expect(ids, q).toEqual([expected.jid]);
      expect(web.body.threads.map((t: { id: number }) => t.id), q).toEqual([expected.row.thread_id]);
    }
  });

  it('requires Wren and validates extension conditions', async () => {
    for (const filter of [{ filename: 'x' }, { deliveredTo: 'me' }, { hasPackage: true }, { phrase: 'blue jacket' }]) {
      const [r] = await jmap([['Email/query', { accountId: account, filter }, 'c']], USING);
      expect(r[1].type).toBe('unsupportedFilter');
    }
    for (const filter of [{ filename: 1 }, { deliveredTo: false }, { hasPackage: 'true' }, { phrase: '' }]) {
      const [r] = await jmap([['Email/query', { accountId: account, filter }, 'c']]);
      expect(r[1].type).toBe('unsupportedFilter');
    }
  });

  it('filter by category and nudged', async () => {
    const a = await receive({ subject: 'Tab A' });
    const b = await receive({ subject: 'Tab B' });
    applyThreadAction(userId, [b.row.thread_id], { type: 'category', category: 'promotions' });
    const promos = (await call('Email/query', { filter: { category: 'promotions' } })).ids as string[];
    const primary = (await call('Email/query', { filter: { category: 'primary' } })).ids as string[];
    expect(promos.some((id) => id.startsWith(`M${b.row.id}T`))).toBe(true);
    expect(promos.some((id) => id.startsWith(`M${a.row.id}T`))).toBe(false);
    expect(primary.some((id) => id.startsWith(`M${a.row.id}T`))).toBe(true);

    run('UPDATE messages SET nudged_at = ? WHERE id = ?', [Date.now(), a.row.id]);
    const nudged = (await call('Email/query', { filter: { nudged: true } })).ids as string[];
    expect(nudged.filter((id) => id.startsWith(`M${a.row.id}T`))).toHaveLength(1);
    expect(nudged.some((id) => id.startsWith(`M${b.row.id}T`))).toBe(false);
    expect(((await call('Email/query', { filter: { nudged: false } })).ids as string[]).some((id) => id.startsWith(`M${a.row.id}T`))).toBe(false);
  });

  it('refuse unknown values and the conditions without the Wren capability', async () => {
    for (const filter of [{ category: 'social' }, { nudged: 'yes' }]) {
      const r = (await jmap([['Email/query', { accountId: account, filter }, 'c']]))[0];
      expect(r[1].type).toBe('unsupportedFilter');
    }
    const r = (await jmap([['Email/query', { accountId: account, filter: { category: 'primary' } }, 'c']], USING))[0];
    expect(r[1].type).toBe('unsupportedFilter');
  });

  it('count each toward the 90-parameter limit', async () => {
    const conditions = Array.from({ length: 91 }, () => ({ category: 'primary' }));
    const r = (await jmap([['Email/query', { accountId: account, filter: { operator: 'AND', conditions } }, 'c']]))[0];
    expect(r[1].type).toBe('unsupportedFilter');
  });
});

describe('Mailbox color', () => {
  it('is read and set on labels, validated, and refused on folders', async () => {
    const made = await call('Mailbox/set', { create: { l: { name: 'Receipts', color: '#AA00ff' } } });
    const id = made.created.l.id as string;
    expect(made.created.l.color).toBe('#aa00ff');
    expect((await call('Mailbox/get', { ids: [id, 'inbox'] })).list.map((b: any) => b.color)).toEqual(['#aa00ff', null]);
    // Without the capability it isn't listed or accepted.
    expect((await call('Mailbox/get', { ids: [id] }, USING)).list[0].color).toBeUndefined();
    const plain = await call('Mailbox/set', { update: { [id]: { color: '#000000' } } }, USING);
    expect(plain.notUpdated[id].type).toBe('invalidProperties');

    const ok = await call('Mailbox/set', { update: { [id]: { color: '#112233' } } });
    expect(ok.updated).toHaveProperty(id);
    expect((await call('Mailbox/get', { ids: [id], properties: ['color'] })).list[0].color).toBe('#112233');
    for (const bad of ['red', '#12345', '#gggggg', 5, null]) {
      expect((await call('Mailbox/set', { update: { [id]: { color: bad } } })).notUpdated[id].type).toBe('invalidProperties');
    }
    expect((await call('Mailbox/set', { create: { x: { name: 'Bad', color: 'blue' } } })).notCreated.x.type).toBe('invalidProperties');
    expect((await call('Mailbox/set', { update: { inbox: { color: '#112233' } } })).notUpdated.inbox.type).toBe('forbidden');
  });
});

describe('avatars', () => {
  it('need an app password and answer 404 when there is no picture', async () => {
    const url = `/jmap/avatar/${account}/${encodeURIComponent('nobody@example.invalid')}`;
    expect((await h.app.request(url)).status).toBe(401);
    expect((await h.app.request(url, { headers: auth() })).status).toBe(404);
    expect((await h.app.request(`/jmap/avatar/u99999/${encodeURIComponent('a@b.c')}`, { headers: auth() })).status).toBe(404);
  });

  it('serve a picture people on this server have, with cache headers and an ETag', async () => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(PNG)], { type: 'image/png' }), 'me.png');
    expect((await h.request('/api/account/avatar', { method: 'POST', body: form })).status).toBe(200);
    const url = `/jmap/avatar/${account}/${encodeURIComponent('admin@wren.test')}`;
    const res = await h.app.request(url, { headers: auth() });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toMatch(/private/);
    const etag = res.headers.get('etag')!;
    expect((await h.app.request(url, { headers: { ...auth(), 'If-None-Match': etag } })).status).toBe(304);
  });
});

describe('changes', () => {
  const changed = async (since: string) => (await call('Email/changes', { sinceState: since }));

  it('report an email after its thread is muted, its tab changes, or a private link is added', async () => {
    const { row, jid } = await receive({ subject: 'Change me' });
    let state = (await call('Email/get', { ids: [jid], properties: ['id'] })).state;
    applyThreadAction(userId, [row.thread_id], { type: 'mute' });
    let c = await changed(state);
    expect(c.updated).toContain(jid);
    state = c.newState;
    applyThreadAction(userId, [row.thread_id], { type: 'category', category: 'updates' });
    c = await changed(state);
    expect(c.updated).toContain(jid);
    state = c.newState;
    run('INSERT INTO private_links (user_id, message_id, days, created_at) VALUES (?, ?, 3, ?)', [userId, row.id, Date.now()]);
    c = await changed(state);
    expect(c.updated).toContain(jid);
  });

  it('report one change per message of a thread', async () => {
    const a = await receive({ subject: 'Thread two', headers: [] });
    run('INSERT INTO messages (user_id, thread_id, folder, direction, message_id, from_addr, to_json, cc_json, bcc_json, subject, date, size, created_at) SELECT user_id, thread_id, folder, direction, message_id || 2, from_addr, to_json, cc_json, bcc_json, subject, date + 1, size, created_at FROM messages WHERE id = ?', [a.row.id]);
    const state = (await call('Email/get', { ids: [a.jid], properties: ['id'] })).state;
    run('UPDATE threads SET muted = 1 WHERE id = ?', [a.row.thread_id]);
    expect((await changed(state)).updated).toHaveLength(2);
  });

  it('report a Mailbox change after a label colour change', async () => {
    const id = (await call('Mailbox/set', { create: { l: { name: 'Colourful' } } })).created.l.id as string;
    const state = (await call('Mailbox/get', { ids: [id] })).state;
    run(`UPDATE labels SET color = '#010203' WHERE name = 'Colourful'`);
    expect((await call('Mailbox/changes', { sinceState: state })).updated).toContain(id);
  });
});
