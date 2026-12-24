import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { all, get, run } from '../src/server/db/index';
import { ingest } from '../src/server/mail/ingest';
import { buildMime } from '../src/server/mail/compose';
import { purgeMessages } from '../src/server/mail/store';
import { wakeSnoozed } from '../src/server/mail/threads';
import { createUser, getPrefs } from '../src/server/services/users';
import { sha256 } from '../src/server/lib/crypto';
import { closeStreams, flushPush, validPushUrl } from '../src/server/jmap/push';
import { encryptPayload } from '../src/server/lib/webpush';
import { decrypt } from './webpush';
import { harness, outbox } from './harness';

const h = harness();
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission', 'urn:ietf:params:jmap:vacationresponse', 'urn:ietf:params:jmap:quota'];
/** Fastmail's (Cyrus's) mail extension, which has the Email "snoozed" property. */
const SNOOZE = 'https://cyrusimap.org/ns/jmap/mail';
let userId: number;
let account: string;
let appPassword: string;
let sendKey: string;

const basic = (user: string, pass: string) => ({ Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });
const auth = () => basic('admin@wren.test', appPassword);

async function jmap(methodCalls: [string, Record<string, unknown>, string][], using = USING) {
  const res = await h.app.request('/jmap/api', { method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ using, methodCalls }) });
  const body = (await res.json()) as any;
  return { status: res.status, body, responses: (body.methodResponses ?? []) as [string, any, string][] };
}

/** The arguments of the one response named `name` (the first, when several share a call id). */
async function call(name: string, args: Record<string, unknown>) {
  const { responses } = await jmap([[name, { accountId: account, ...args }, 'c']]);
  if (responses[0][0] === 'error') throw new Error(`${name}: ${JSON.stringify(responses[0][1])}`);
  return responses[0][1];
}

async function deliver(subject: string, text = 'Hello there') {
  const { raw } = await buildMime({ from: { address: 'grace@example.com', name: 'Grace Hopper' }, to: [{ address: 'admin@wren.test' }], subject, text });
  return ingest(raw, { rcptTo: ['admin@wren.test'], source: 'test' });
}

const idsIn = async (mailbox: string) => (await call('Email/query', { filter: { inMailbox: mailbox } })).ids as string[];

beforeAll(async () => {
  await h.setup();
  await h.login('admin@wren.test', 'a very long password', 'admin');
  userId = get<{ id: number }>(`SELECT id FROM users WHERE email = 'admin@wren.test'`)!.id;
  account = `u${userId}`;
  // Start from an empty mailbox (setup leaves a welcome message).
  purgeMessages(all<{ id: number }>('SELECT id FROM messages').map((r) => r.id));
});

afterEach(() => vi.unstubAllGlobals());
afterAll(() => closeStreams());

describe('signing in', () => {
  it('is off until an admin turns it on', async () => {
    expect((await h.app.request('/jmap/session')).status).toBe(404);
    expect((await h.call('GET', '/api/account/mail-apps')).body.enabled).toBe(false);
    const refused = await h.call('POST', '/api/account/api-keys', { name: 'Phone', scope: 'mail' });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/turned off/);

    expect((await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': true })).status).toBe(200);
    const created = await h.call('POST', '/api/account/api-keys', { name: 'Phone', scope: 'mail' });
    expect(created.body.scope).toBe('mail');
    appPassword = created.body.key;
    sendKey = (await h.call('POST', '/api/account/api-keys', { name: 'Website' })).body.key;
    const keys = (await h.call('GET', '/api/account/api-keys')).body.keys;
    expect(keys.map((k: any) => [k.name, k.scope]).sort()).toEqual([
      ['Phone', 'mail'],
      ['Website', 'send'],
    ]);
    expect((await h.call('GET', '/api/account/mail-apps')).body).toMatchObject({ enabled: true, username: 'admin@wren.test' });
  });

  it('takes app passwords, never the account password or a sending key', async () => {
    const none = await h.app.request('/jmap/session');
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/^Basic realm="Wren"/);
    expect((await h.app.request('/jmap/session', { headers: basic('admin@wren.test', 'a very long password') })).status).toBe(401);
    expect((await h.app.request('/jmap/session', { headers: basic('admin@wren.test', sendKey) })).status).toBe(401);
    expect((await h.app.request('/jmap/session', { headers: { Authorization: `Bearer ${sendKey}` } })).status).toBe(401);
    expect((await h.app.request('/jmap/session', { headers: basic('someone@wren.test', appPassword) })).status).toBe(401);
    // The username is case-insensitive; Bearer works too.
    expect((await h.app.request('/jmap/session', { headers: basic('Admin@Wren.test', appPassword) })).status).toBe(200);
    expect((await h.app.request('/jmap/session', { headers: { Authorization: `Bearer ${appPassword}` } })).status).toBe(200);
  });

  it('describes the account in the session', async () => {
    const res = await h.app.request('/jmap/session', { headers: auth() });
    expect(res.headers.get('cache-control')).toBe('no-store');
    const s = (await res.json()) as any;
    expect(Object.keys(s.capabilities)).toEqual(expect.arrayContaining(USING));
    expect(s.capabilities['urn:ietf:params:jmap:core']).toMatchObject({ maxCallsInRequest: 16, maxObjectsInGet: 500 });
    expect(s.accounts[account]).toMatchObject({ name: 'admin@wren.test', isPersonal: true, isReadOnly: false });
    expect(s.primaryAccounts['urn:ietf:params:jmap:mail']).toBe(account);
    expect(s.apiUrl).toMatch(/\/jmap\/api$/);
    expect(s.downloadUrl).toContain('{accountId}/{blobId}/{name}');
    expect(s.state).toMatch(/^\w{16}$/);

    const wellKnown = await h.app.request('/.well-known/jmap');
    expect(wellKnown.status).toBe(301);
    expect(wellKnown.headers.get('location')).toBe('/jmap/session');
  });

  it('slows down guessing', async () => {
    const ip = { 'cf-connecting-ip': '203.0.113.9' };
    for (let i = 0; i < 20; i++) expect((await h.app.request('/jmap/session', { headers: { ...ip, ...basic('admin@wren.test', `wren_guess${i}`) } })).status).toBe(401);
    // Even the right password is refused from that address for a while.
    expect((await h.app.request('/jmap/session', { headers: { ...ip, ...auth() } })).status).toBe(429);
    expect((await h.app.request('/jmap/session', { headers: auth() })).status).toBe(200);
  });
});

describe('requests', () => {
  it('reports request and method errors', async () => {
    expect((await jmap([['Mailbox/get', { accountId: account }, '0']], ['urn:example:nope'])).body.type).toBe('urn:ietf:params:jmap:error:unknownCapability');
    const notJson = await h.app.request('/jmap/api', { method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: '{nope' });
    expect(((await notJson.json()) as any).type).toBe('urn:ietf:params:jmap:error:notJSON');
    const { responses } = await jmap([
      ['Mailbox/get', { accountId: 'u999' }, 'a'],
      ['Nope/get', { accountId: account }, 'b'],
      ['Email/get', { accountId: account, '#ids': { resultOf: 'zz', name: 'Email/query', path: '/ids' } }, 'c'],
      ['Email/get', { accountId: account, properties: ['bogus'], ids: [] }, 'd'],
    ]);
    expect(responses.map(([n, r, id]) => [n, r.type, id])).toEqual([
      ['error', 'accountNotFound', 'a'],
      ['error', 'unknownMethod', 'b'],
      ['error', 'invalidResultReference', 'c'],
      ['error', 'invalidArguments', 'd'],
    ]);
  });
});

describe('reading mail', () => {
  beforeAll(async () => {
    await deliver('Quarterly invoice', 'Your invoice for the quarter is attached.');
    await deliver('Garden party', 'Bring a hat.');
  });

  it('lists the folders as mailboxes, with counts', async () => {
    const { list } = await call('Mailbox/get', { ids: null });
    const byRole = Object.fromEntries(list.map((m: any) => [m.role, m]));
    expect(Object.keys(byRole).sort()).toEqual(['archive', 'drafts', 'inbox', 'junk', 'sent', 'snoozed', 'trash']);
    expect(byRole.inbox).toMatchObject({ id: 'inbox', name: 'Inbox', totalEmails: 2, unreadEmails: 2, totalThreads: 2, unreadThreads: 2 });
    expect(byRole.inbox.myRights).toMatchObject({ mayReadItems: true, mayAddItems: true });
    expect(byRole.junk.name).toBe('Spam');
  });

  it('queries and reads email, following result references', async () => {
    const { responses } = await jmap([
      ['Email/query', { accountId: account, filter: { inMailbox: 'inbox' }, sort: [{ property: 'receivedAt', isAscending: false }], calculateTotal: true }, 'q'],
      [
        'Email/get',
        {
          accountId: account,
          '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: ['subject', 'from', 'keywords', 'mailboxIds', 'threadId', 'preview', 'textBody', 'bodyValues', 'receivedAt'],
          fetchTextBodyValues: true,
        },
        'g',
      ],
      ['Thread/get', { accountId: account, '#ids': { resultOf: 'g', name: 'Email/get', path: '/list/*/threadId' } }, 't'],
    ]);
    const [, query] = responses[0];
    expect(query.total).toBe(2);
    const [, got] = responses[1];
    const invoice = got.list.find((e: any) => e.subject === 'Quarterly invoice');
    expect(invoice.from).toEqual([{ name: 'Grace Hopper', email: 'grace@example.com' }]);
    expect(invoice.mailboxIds).toEqual({ inbox: true });
    expect(invoice.keywords).toEqual({});
    expect(invoice.preview).toMatch(/invoice for the quarter/);
    expect(invoice.bodyValues[invoice.textBody[0].partId].value).toMatch(/Your invoice for the quarter is attached/);
    const [, threads] = responses[2];
    expect(threads.list).toHaveLength(2);
    expect(threads.list.find((t: any) => t.id === invoice.threadId).emailIds).toEqual([invoice.id]);
  });

  it('searches and highlights', async () => {
    const ids = (await call('Email/query', { filter: { text: 'invoice' } })).ids;
    expect(ids).toHaveLength(1);
    expect((await call('Email/query', { filter: { from: 'grace' } })).ids).toHaveLength(2);
    expect((await call('Email/query', { filter: { operator: 'NOT', conditions: [{ subject: 'garden' }] } })).ids).toEqual(ids);
    const { list } = await call('SearchSnippet/get', { filter: { text: 'invoice' }, emailIds: ids });
    expect(list[0].subject).toContain('<mark>');
  });

  it('serves headers in the forms apps ask for', async () => {
    const [id] = (await call('Email/query', { filter: { subject: 'garden' } })).ids;
    const { list } = await call('Email/get', { ids: [id], properties: ['header:Subject:asText', 'header:From:asAddresses', 'messageId'] });
    expect(list[0]['header:Subject:asText']).toBe('Garden party');
    expect(list[0]['header:From:asAddresses']).toEqual([{ name: 'Grace Hopper', email: 'grace@example.com' }]);
    expect(list[0].messageId[0]).toMatch(/@/);
  });
});

describe('changes', () => {
  it('follows changes made anywhere, including the web app', async () => {
    const before = (await call('Email/get', { ids: [] })).state;
    const boxState = (await call('Mailbox/get', { ids: [] })).state;
    await deliver('Train tickets');
    await deliver('Bus tickets');
    const [ticket] = (await call('Email/query', { filter: { subject: 'train' } })).ids;
    const [bus] = (await call('Email/query', { filter: { subject: 'bus' } })).ids;

    // A page at a time, when asked.
    const paged = await call('Email/changes', { sinceState: before, maxChanges: 1 });
    expect(paged).toMatchObject({ created: [ticket], hasMoreChanges: true });
    expect(await call('Email/changes', { sinceState: paged.newState })).toMatchObject({ created: [bus], hasMoreChanges: false });

    let changes = await call('Email/changes', { sinceState: before });
    expect(changes).toMatchObject({ created: [ticket, bus], updated: [], destroyed: [], hasMoreChanges: false });

    // Archive it in the web app.
    const threadId = get<{ thread_id: number }>(`SELECT thread_id FROM messages WHERE subject = 'Train tickets'`)!.thread_id;
    h.as('admin');
    expect((await h.call('POST', '/api/mail/threads/actions', { threadIds: [threadId], action: { type: 'archive' } })).status).toBe(200);
    changes = await call('Email/changes', { sinceState: changes.newState });
    expect(changes).toMatchObject({ created: [], updated: [ticket], destroyed: [] });
    const got = await call('Email/get', { ids: [ticket], properties: ['mailboxIds'] });
    expect(got.list[0].mailboxIds).toEqual({ archive: true });

    const boxes = await call('Mailbox/changes', { sinceState: boxState });
    expect(boxes.updated).toEqual(expect.arrayContaining(['inbox', 'archive']));
    expect(boxes.updatedProperties).toEqual(['totalEmails', 'unreadEmails', 'totalThreads', 'unreadThreads']);

    expect((await call('Email/changes', { sinceState: changes.newState })).updated).toEqual([]);
    expect((await call('Thread/changes', { sinceState: before })).created).toHaveLength(2);
  });

  it('refuses old states after a rollback or restore, so apps start over', async () => {
    const state = (await call('Email/get', { ids: [] })).state;
    const { modseq } = get<{ modseq: number }>('SELECT modseq FROM jmap_modseq WHERE user_id = ?', [userId])!;
    await deliver('Before the rollback');
    const ahead = (await call('Email/get', { ids: [] })).state;
    // Point-in-time recovery to the moment of `state`: the log after it is gone…
    run('DELETE FROM jmap_changes WHERE user_id = ? AND modseq > ?', [userId, modseq]);
    run('UPDATE jmap_modseq SET modseq = ? WHERE user_id = ?', [modseq, userId]);
    // …and something else happens instead, reaching the same counter.
    await deliver('After the rollback');
    expect((await call('Email/get', { ids: [] })).state).not.toBe(ahead);
    const { responses } = await jmap([['Email/changes', { accountId: account, sinceState: ahead }, 'x']]);
    expect(responses[0]).toEqual(['error', expect.objectContaining({ type: 'cannotCalculateChanges' }), 'x']);
    // A state from before the rollback point still works.
    expect((await call('Email/changes', { sinceState: state })).created).toHaveLength(1);

    // Restoring a backup clears the log (as backup.finish does).
    run('DELETE FROM jmap_changes');
    run('DELETE FROM jmap_modseq');
    await deliver('After the restore');
    const again = await jmap([['Email/changes', { accountId: account, sinceState: state }, 'y']]);
    expect(again.responses[0][1].type).toBe('cannotCalculateChanges');
    const bad = await jmap([['Email/changes', { accountId: account, sinceState: 'garbage' }, 'z']]);
    expect(bad.responses[0][1].type).toBe('cannotCalculateChanges');
  });
});

describe('organizing', () => {
  it('sets keywords and moves between mailboxes', async () => {
    const [id] = await idsIn('inbox');
    const res = await call('Email/set', { update: { [id]: { 'keywords/$seen': true, 'keywords/$flagged': true, 'keywords/$forwarded': true } } });
    expect(res.updated).toEqual({ [id]: null });
    const row = get<any>('SELECT is_read, is_starred, keywords FROM messages WHERE id = ?', [Number(/^M(\d+)/.exec(id)![1])]);
    expect(row).toMatchObject({ is_read: 1, is_starred: 1 });
    expect(JSON.parse(row.keywords)).toEqual(['$forwarded']);
    expect((await call('Email/get', { ids: [id], properties: ['keywords'] })).list[0].keywords).toEqual({ $seen: true, $flagged: true, $forwarded: true });

    await call('Email/set', { update: { [id]: { mailboxIds: { trash: true } } } });
    expect((await call('Email/get', { ids: [id], properties: ['mailboxIds'] })).list[0].mailboxIds).toEqual({ trash: true });
    await call('Email/set', { update: { [id]: { mailboxIds: { inbox: true } } } });

    // Two folders at once can't be.
    const twice = await call('Email/set', { update: { [id]: { mailboxIds: { inbox: true, archive: true } } } });
    expect(twice.notUpdated[id].type).toBe('invalidProperties');
  });

  it('learns from Junk and Not Junk like the web app', async () => {
    const [id] = await idsIn('inbox');
    const verdict = () => get<{ verdict: string }>('SELECT verdict FROM sender_verdicts WHERE user_id = ? AND sender = ?', [userId, 'grace@example.com'])?.verdict;
    await call('Email/set', { update: { [id]: { mailboxIds: { junk: true } } } });
    expect(verdict()).toBe('spam');
    // Moving it back takes the report back.
    await call('Email/set', { update: { [id]: { mailboxIds: { inbox: true } } } });
    expect(verdict()).toBeUndefined();
  });

  it('turns labels into mailboxes', async () => {
    const created = await call('Mailbox/set', { create: { r: { name: 'Receipts' } } });
    const box = created.created.r.id as string;
    expect(box).toMatch(/^L\d+C\d+$/);
    const [id] = await idsIn('inbox');
    await call('Email/set', { update: { [id]: { [`mailboxIds/${box}`]: true } } });
    expect(await idsIn(box)).toEqual([id]);
    expect((await call('Mailbox/get', { ids: [box] })).list[0]).toMatchObject({ name: 'Receipts', role: null, totalEmails: 1 });

    // Taking it out of the inbox, leaving only the label, archives it.
    await call('Email/set', { update: { [id]: { 'mailboxIds/inbox': null } } });
    expect((await call('Email/get', { ids: [id], properties: ['mailboxIds'] })).list[0].mailboxIds).toEqual({ archive: true, [box]: true });

    const forbidden = await call('Mailbox/set', { destroy: ['inbox'], update: { inbox: { name: 'Mine' } } });
    expect(forbidden.notDestroyed.inbox.type).toBe('forbidden');
    expect(forbidden.notUpdated.inbox.type).toBe('forbidden');
    expect((await call('Mailbox/set', { destroy: [box] })).notDestroyed[box].type).toBe('mailboxHasEmail');
    expect((await call('Mailbox/set', { destroy: [box], onDestroyRemoveEmails: true })).destroyed).toEqual([box]);
    // The email itself stays (labels aren't where mail lives).
    expect((await call('Email/get', { ids: [id], properties: ['mailboxIds'] })).list[0].mailboxIds).toEqual({ archive: true });
  });
});

describe('writing and sending', () => {
  it('saves a draft and sends it, moving it to Sent', async () => {
    const identities = await call('Identity/get', { ids: null });
    const me = identities.list.find((i: any) => i.email === 'admin@wren.test');
    expect(me).toMatchObject({ name: 'Ada Admin', mayDelete: false });

    const { responses } = await jmap([
      [
        'Email/set',
        {
          accountId: account,
          create: {
            draft: {
              mailboxIds: { drafts: true },
              keywords: { $draft: true, $seen: true },
              from: [{ email: 'admin@wren.test', name: 'Ada Admin' }],
              to: [{ name: 'Grace', email: 'grace@example.com' }],
              subject: 'Lunch?',
              textBody: [{ partId: 'body', type: 'text/plain' }],
              bodyValues: { body: { value: 'Noon at the usual place?' } },
            },
          },
        },
        'd',
      ],
      [
        'EmailSubmission/set',
        {
          accountId: account,
          create: { send: { identityId: me.id, emailId: '#draft' } },
          onSuccessUpdateEmail: { '#send': { 'mailboxIds/drafts': null, 'mailboxIds/sent': true, 'keywords/$draft': null } },
        },
        's',
      ],
    ]);
    expect(responses.map(([n, , id]) => [n, id])).toEqual([
      ['Email/set', 'd'],
      ['EmailSubmission/set', 's'],
      ['Email/set', 's'],
    ]);
    const draft = responses[0][1].created.draft;
    expect(responses[1][1].created.send).toMatchObject({ undoStatus: 'final' });
    expect(Object.keys(responses[2][1].updated)).toEqual([draft.id]);

    const [job] = await outbox('user');
    expect(job.to).toEqual(['grace@example.com']);
    expect(job.raw).toMatch(/^Subject: Lunch\?/m);
    expect(job.text).toContain('Noon at the usual place?');
    const got = await call('Email/get', { ids: [draft.id], properties: ['mailboxIds', 'keywords'] });
    expect(got.list[0]).toMatchObject({ mailboxIds: { sent: true }, keywords: { $seen: true } });

    const subs = await call('EmailSubmission/get', { ids: null });
    expect(subs.list[0]).toMatchObject({ emailId: draft.id, identityId: me.id, undoStatus: 'final' });
  });

  it('only creates drafts with Email/set', async () => {
    const res = await call('Email/set', { create: { x: { mailboxIds: { inbox: true }, subject: 'Sneaky' } } });
    expect(res.notCreated.x.type).toBe('invalidProperties');
  });

  it('keeps the vacation reply in step with Settings', async () => {
    await call('VacationResponse/set', { update: { singleton: { isEnabled: true, subject: 'Away', textBody: 'Back on Monday.' } } });
    const { list } = await call('VacationResponse/get', { ids: null });
    expect(list[0]).toMatchObject({ id: 'singleton', isEnabled: true, subject: 'Away', textBody: 'Back on Monday.' });
    expect(getPrefs(userId).vacation).toMatchObject({ enabled: true, subject: 'Away' });
    await call('VacationResponse/set', { update: { singleton: { isEnabled: false } } });
  });

  it('reports the storage quota', async () => {
    const { list } = await call('Quota/get', { ids: null });
    expect(list[0]).toMatchObject({ id: 'mail', resourceType: 'octets', scope: 'account', types: ['Email'] });
    expect(list[0].used).toBeGreaterThan(0);
  });
});

describe('blobs', () => {
  it('uploads, imports and downloads', async () => {
    const { raw } = await buildMime({ from: { address: 'linus@example.net', name: 'Linus' }, to: [{ address: 'admin@wren.test' }], subject: 'Imported from elsewhere', text: 'An old message' });
    const up = await h.app.request(`/jmap/upload/${account}/`, { method: 'POST', headers: { ...auth(), 'Content-Type': 'message/rfc822' }, body: new Uint8Array(raw) as BodyInit });
    expect(up.status).toBe(201);
    const blob = (await up.json()) as any;
    expect(blob).toMatchObject({ accountId: account, type: 'message/rfc822', size: raw.length });

    const imported = await call('Email/import', { emails: { i: { blobId: blob.blobId, mailboxIds: { archive: true }, keywords: { $seen: true }, receivedAt: '2024-01-02T03:04:05Z' } } });
    const email = imported.created.i;
    expect(email.id).toMatch(/^M/);
    const got = (await call('Email/get', { ids: [email.id], properties: ['subject', 'mailboxIds', 'keywords', 'receivedAt', 'blobId'] })).list[0];
    expect(got).toMatchObject({ subject: 'Imported from elsewhere', mailboxIds: { archive: true }, keywords: { $seen: true }, receivedAt: '2024-01-02T03:04:05Z' });
    const twice = await call('Email/import', { emails: { i: { blobId: blob.blobId, mailboxIds: { archive: true } } } });
    expect(twice.notCreated.i).toMatchObject({ type: 'alreadyExists', existingId: email.id });

    const down = await h.app.request(`/jmap/download/${account}/${got.blobId}/old.eml?accept=message/rfc822`, { headers: auth() });
    expect(down.status).toBe(200);
    expect(down.headers.get('content-type')).toBe('message/rfc822');
    expect(down.headers.get('content-disposition')).toMatch(/^attachment; filename="old.eml"/);
    expect(down.headers.get('content-security-policy')).toContain('sandbox');
    expect(await down.text()).toMatch(/^Subject: Imported from elsewhere/m);

    expect((await h.app.request(`/jmap/download/u999/${got.blobId}/old.eml`, { headers: auth() })).status).toBe(404);
    expect((await h.app.request(`/jmap/download/${account}/R1C1/x.eml`, { headers: auth() })).status).toBe(404);
  });

  it('attaches uploaded files to drafts', async () => {
    const up = await h.app.request(`/jmap/upload/${account}/`, { method: 'POST', headers: { ...auth(), 'Content-Type': 'text/csv' }, body: 'a,b\n1,2\n' });
    const blob = (await up.json()) as any;
    const res = await call('Email/set', {
      create: {
        d: {
          mailboxIds: { drafts: true },
          subject: 'Numbers',
          to: [{ email: 'grace@example.com' }],
          textBody: [{ partId: '1', type: 'text/plain' }],
          bodyValues: { '1': { value: 'See attached' } },
          attachments: [{ blobId: blob.blobId, type: 'text/csv', name: 'numbers.csv' }],
        },
      },
    });
    const id = res.created.d.id;
    const got = (await call('Email/get', { ids: [id], properties: ['attachments', 'hasAttachment'] })).list[0];
    expect(got.hasAttachment).toBe(true);
    expect(got.attachments[0]).toMatchObject({ name: 'numbers.csv', type: 'text/csv', size: 8 });
    const file = await h.app.request(`/jmap/download/${account}/${got.attachments[0].blobId}/numbers.csv`, { headers: auth() });
    expect(await file.text()).toBe('a,b\n1,2\n');

    // Editing the draft in the web app gives it a new id and a new raw blob (JMAP emails never change).
    const state = (await call('Email/get', { ids: [] })).state;
    const raw1 = (await call('Email/get', { ids: [id], properties: ['blobId'] })).list[0].blobId;
    const dbId = Number(/^M(\d+)/.exec(id)![1]);
    const attachment = get<{ id: number }>('SELECT id FROM attachments WHERE message_id = ?', [dbId])!.id;
    h.as('admin');
    expect((await h.call('PUT', `/api/compose/drafts/${dbId}`, { to: 'grace@example.com', subject: 'Numbers, again', html: '<p>See attached</p>', attachments: [attachment] })).status).toBe(200);
    const changes = await call('Email/changes', { sinceState: state });
    expect(changes.destroyed).toEqual([id]);
    expect(changes.created).toHaveLength(1);
    const edited = changes.created[0];
    expect(edited).toMatch(new RegExp(`^M${dbId}T\\d+C\\d+V1$`));
    const now = (await call('Email/get', { ids: [id, edited], properties: ['subject', 'blobId'] }));
    expect(now.notFound).toEqual([id]);
    expect(now.list[0].subject).toBe('Numbers, again');
    expect(now.list[0].blobId).not.toBe(raw1);
    expect((await h.app.request(`/jmap/download/${account}/${raw1}/d.eml`, { headers: auth() })).status).toBe(404);
    expect(await (await h.app.request(`/jmap/download/${account}/${now.list[0].blobId}/d.eml`, { headers: auth() })).text()).toMatch(/^Subject: Numbers, again/m);

    const destroyed = await call('Email/set', { destroy: [edited] });
    expect(destroyed.destroyed).toEqual([edited]);
  });
});

// ── Contacts and Wren's additions ─────────────────────────────────────────────

describe('contacts and Wren’s additions', () => {
  const CONTACTS = 'urn:ietf:params:jmap:contacts';
  const WREN = 'https://github.com/genisis-lab/mail/jmap';
  const using = [...USING, CONTACTS, WREN];
  const callWith = async (name: string, args: Record<string, unknown>) => {
    const { responses } = await jmap([[name, { accountId: account, ...args }, 'c']], using);
    return responses[0];
  };

  it('offers them in the session', async () => {
    const s = (await (await h.app.request('/jmap/session', { headers: auth() })).json()) as any;
    expect(Object.keys(s.capabilities)).toEqual(expect.arrayContaining([CONTACTS, WREN]));
    expect(s.accounts[account].accountCapabilities[CONTACTS]).toEqual({ mayCreateAddressBook: false });
    expect(s.primaryAccounts[CONTACTS]).toBe(account);
  });

  it('lists saved contacts and people you wrote to, best match first', async () => {
    run('DELETE FROM contacts WHERE user_id = ?', [userId]);
    const t = Date.now();
    run(`INSERT INTO contacts (user_id, email, name, company, saved, times_contacted, created_at) VALUES (?, 'ada@example.com', 'Ada Lovelace', 'Analytical', 1, 0, ?)`, [userId, t]);
    run(`INSERT INTO contacts (user_id, email, name, saved, times_contacted, created_at) VALUES (?, 'adam@example.com', 'Adam', 0, 5, ?)`, [userId, t]);
    run(`INSERT INTO contacts (user_id, email, name, saved, times_contacted, created_at) VALUES (?, 'zed@example.com', '', 0, 9, ?)`, [userId, t]);

    const [, books] = await callWith('AddressBook/get', { ids: null });
    expect(books.list.map((b: any) => [b.id, b.isDefault, b.myRights.mayWrite])).toEqual([
      ['contacts', true, false],
      ['recent', false, false],
    ]);

    const [, q] = await callWith('ContactCard/query', { filter: { text: 'ada' }, limit: 10 });
    expect(q.ids).toHaveLength(2);
    const [, got] = await callWith('ContactCard/get', { ids: [...q.ids, 'K999C1'] });
    expect(got.notFound).toEqual(['K999C1']);
    expect(got.list[0]).toMatchObject({
      '@type': 'Card',
      version: '1.0',
      kind: 'individual',
      addressBookIds: { contacts: true },
      name: { full: 'Ada Lovelace' },
      emails: { e1: { '@type': 'EmailAddress', address: 'ada@example.com' } },
      organizations: { o1: { name: 'Analytical' } },
    });
    expect(got.list[0].uid).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(got.list[1]).toMatchObject({ addressBookIds: { recent: true }, emails: { e1: { address: 'adam@example.com' } } });

    const [, recent] = await callWith('ContactCard/query', { filter: { inAddressBook: 'recent' }, calculateTotal: true });
    expect(recent.total).toBe(2);
    // Wildcards in a search are just characters.
    expect((await callWith('ContactCard/query', { filter: { text: '%' } }))[1].ids).toEqual([]);
    expect((await callWith('ContactCard/query', { filter: { kind: 'group' } }))[1].type).toBe('unsupportedFilter');

    // States change when contacts do, and /changes asks apps to fetch again.
    const [, changes] = await callWith('ContactCard/changes', { sinceState: got.state });
    expect(changes.created).toEqual([]);
    run(`UPDATE contacts SET name = 'Ada King' WHERE user_id = ? AND email = 'ada@example.com'`, [userId]);
    expect((await callWith('ContactCard/changes', { sinceState: got.state }))[1].type).toBe('cannotCalculateChanges');

    // Without the capability in "using", the methods aren't there.
    expect((await jmap([['ContactCard/query', { accountId: account }, 'c']])).responses[0][1].type).toBe('unknownMethod');
  });

  it('takes "id" among the properties asked for', async () => {
    const [, got] = await callWith('Mailbox/get', { ids: ['inbox'], properties: ['id', 'name'] });
    expect(got.list[0]).toEqual({ id: 'inbox', name: 'Inbox' });
  });

  it('shows and answers calendar invitations', async () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'METHOD:REQUEST',
      'BEGIN:VEVENT',
      'UID:jmap-invite@northwind.example',
      'DTSTART:20261216T170000Z',
      'DTEND:20261216T173000Z',
      'ORGANIZER;CN=Maya Chen:mailto:maya@northwind.example',
      'ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:admin@wren.test',
      'SUMMARY:Planning',
      'STATUS:CONFIRMED',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const { raw } = await buildMime({
      from: { address: 'maya@northwind.example', name: 'Maya Chen' },
      to: [{ address: 'admin@wren.test' }],
      subject: 'Invitation: Planning',
      text: 'You are invited',
      calendar: { method: 'REQUEST', content: ics },
    });
    await ingest(raw, { rcptTo: ['admin@wren.test'], source: 'test' });
    const [id] = (await call('Email/query', { filter: { subject: 'Invitation: Planning' } })).ids;

    const [, got] = await callWith('Email/get', { ids: [id], properties: ['subject', 'invite'] });
    expect(got.list[0].invite).toMatchObject({ method: 'REQUEST', summary: 'Planning', start: '2026-12-16T17:00:00Z', canReply: true, me: { email: 'admin@wren.test' } });
    // Only with Wren's capability.
    expect((await jmap([['Email/get', { accountId: account, ids: [id], properties: ['invite'] }, 'c']])).responses[0][1].type).toBe('invalidArguments');

    const [, reply] = await callWith('Invite/reply', { emailId: id, status: 'accepted' });
    expect(reply).toMatchObject({ emailId: id, status: 'accepted', to: 'maya@northwind.example' });
    expect((await outbox('user')).some((j) => j.subject === 'Accepted: Planning')).toBe(true);
    expect((await callWith('Invite/reply', { emailId: id, status: 'maybe' }))[1].type).toBe('invalidArguments');
  });

  it('unsubscribes from a mailing list', async () => {
    const { raw } = await buildMime({
      from: { address: 'list@news.example', name: 'Weekly' },
      to: [{ address: 'admin@wren.test' }],
      subject: 'Weekly digest',
      text: 'News',
      headers: { 'List-Unsubscribe': '<https://news.example.com/unsub/abc>, <mailto:leave@news.example>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    });
    await ingest(raw, { rcptTo: ['admin@wren.test'], source: 'test' });
    const [id] = (await call('Email/query', { filter: { subject: 'Weekly digest' } })).ids;
    const [plain] = (await call('Email/query', { filter: { subject: 'Invitation: Planning' } })).ids;
    const [, got] = await callWith('Email/get', { ids: [id, plain], properties: ['canUnsubscribe', 'unsubscribed'] });
    expect(got.list).toEqual([
      { id, canUnsubscribe: true, unsubscribed: false },
      { id: plain, canUnsubscribe: false, unsubscribed: false },
    ]);

    const posts: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      posts.push(url);
      return new Response('', { status: 200 });
    });
    const [, done] = await callWith('MailingList/unsubscribe', { emailId: id });
    expect(done).toEqual({ accountId: account, emailId: id, method: 'one-click', sender: 'list@news.example' });
    expect(posts).toEqual(['https://news.example.com/unsub/abc']);
    expect((await callWith('Email/get', { ids: [id], properties: ['unsubscribed'] }))[1].list[0].unsubscribed).toBe(true);
    expect((await callWith('MailingList/unsubscribe', { emailId: plain }))[1].type).toBe('invalidArguments');
  });

  it('previews PGP/MIME mail as an encrypted message', async () => {
    const raw = [
      'From: Maya Chen <maya@northwind.example>',
      'To: admin@wren.test',
      'Subject: Sealed',
      'Message-ID: <sealed@northwind.example>',
      'Date: Wed, 11 Nov 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="b1"',
      '',
      '--b1',
      'Content-Type: application/pgp-encrypted',
      '',
      'Version: 1',
      '--b1',
      'Content-Type: application/octet-stream; name="encrypted.asc"',
      '',
      '-----BEGIN PGP MESSAGE-----',
      '',
      'wcBMA0000000000000AQgAn0',
      '-----END PGP MESSAGE-----',
      '--b1--',
      '',
    ].join('\r\n');
    await ingest(Buffer.from(raw), { rcptTo: ['admin@wren.test'], source: 'test' });
    const [id] = (await call('Email/query', { filter: { subject: 'Sealed' } })).ids;
    expect((await call('Email/get', { ids: [id], properties: ['preview'] })).list[0].preview).toBe('Encrypted message');
  });

  it('sends a message as a private link', async () => {
    const me = (await call('Identity/get', { ids: null })).list.find((i: any) => i.email === 'admin@wren.test');
    const draft = {
      mailboxIds: { drafts: true },
      keywords: { $draft: true, $seen: true },
      from: [{ email: 'admin@wren.test' }],
      to: [{ email: 'kim@example.com' }],
      subject: 'Private numbers',
      textBody: [{ partId: 'b', type: 'text/plain' }],
      bodyValues: { b: { value: 'SECRET-123' } },
    };
    const { responses } = await jmap(
      [
        ['Email/set', { accountId: account, create: { d: draft, e: { ...draft, subject: 'Not sent' } } }, 'd'],
        ['EmailSubmission/set', { accountId: account, create: { s: { identityId: me.id, emailId: '#d', privateLinkDays: 7 } } }, 's'],
        ['EmailSubmission/set', { accountId: account, create: { t: { identityId: me.id, emailId: '#e', privateLinkDays: 3 } } }, 't'],
      ],
      using,
    );
    expect(responses[1][1].created.s).toBeTruthy();
    expect(responses[2][1].notCreated.t.type).toBe('invalidProperties');
    const msg = get<{ id: number }>(`SELECT id FROM messages WHERE subject = 'Private numbers'`)!;
    expect(get('SELECT days FROM private_links WHERE message_id = ?', [msg.id])).toEqual({ days: 7 });
    const job = (await outbox('user')).find((j) => j.subject === 'Private numbers')!;
    expect(job.text).not.toContain('SECRET-123');
  });

  it('finds PGP keys and the passphrase-protected key backup', async () => {
    const armored = '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nxx\n-----END PGP PUBLIC KEY BLOCK-----';
    run(`INSERT INTO pgp_keys (user_id, own, fingerprint, name, emails, armored, created_at) VALUES (?, 0, 'F1', 'Kim', '["kim@example.com"]', ?, ?)`, [userId, armored, Date.now()]);
    const [, found] = await callWith('PgpKey/lookup', { addresses: ['KIM@example.com', 'nobody@example.com'] });
    expect(found.keys).toEqual({ 'kim@example.com': [{ fingerprint: 'F1', armored }] });

    expect((await callWith('PgpBackup/get', { ids: null }))[1].list).toEqual([]);
    run(`INSERT INTO pgp_backups (user_id, fingerprint, armored, updated_at) VALUES (?, 'F2', 'ENCRYPTED KEY', ?)`, [userId, Date.UTC(2026, 10, 1)]);
    const [, backup] = await callWith('PgpBackup/get', { ids: null });
    expect(backup.list).toEqual([{ id: 'singleton', fingerprint: 'F2', armored: 'ENCRYPTED KEY', updatedAt: '2026-11-01T00:00:00Z' }]);
  });

  it('tells the web app how much storage is used', async () => {
    const me = (await h.call('GET', '/api/auth/me')).body.user;
    expect(me.storage.used).toBeGreaterThan(0);
    expect(me.storage.limit).toBeGreaterThan(me.storage.used);
  });
});

// ── Push ──────────────────────────────────────────────────────────────────────

describe('push', () => {
  it('only pushes to public https addresses', () => {
    expect(validPushUrl('https://push.example.com/abc')).toBe(true);
    for (const bad of ['http://push.example.com/abc', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://localhost/x', 'https://printer.local/x', 'https://intranet/x', 'https://u:p@push.example.com/x']) {
      expect(validPushUrl(bad)).toBe(false);
    }
  });

  it('encrypts so only the app can read it', async () => {
    const ua = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    const uaPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
    const secret = crypto.getRandomValues(new Uint8Array(16));
    const body = await encryptPayload(new TextEncoder().encode('{"hello":1}'), Buffer.from(uaPublic).toString('base64url'), Buffer.from(secret).toString('base64url'));
    expect(await decrypt(body, ua, uaPublic, secret)).toEqual({ hello: 1 });
  });

  it('verifies a subscription, then pushes state changes and new mail', async () => {
    const ua = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    const uaPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
    const secret = crypto.getRandomValues(new Uint8Array(16));
    const seen: { url: string; headers: Headers; body: Uint8Array }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen.push({ url, headers: new Headers(init.headers), body: init.body as Uint8Array });
      return new Response(null, { status: 201 });
    });

    const bad = await jmap([['PushSubscription/set', { create: { p: { deviceClientId: 'phone', url: 'https://10.0.0.1/hook' } } }, 'p']]);
    expect(bad.responses[0][1].notCreated.p.type).toBe('invalidProperties');

    const keys = { p256dh: Buffer.from(uaPublic).toString('base64url'), auth: Buffer.from(secret).toString('base64url') };
    const { responses } = await jmap([['PushSubscription/set', { create: { p: { deviceClientId: 'phone', url: 'https://push.example.com/abc', keys, types: ['Email', 'EmailDelivery'] } } }, 'p']]);
    const sub = responses[0][1].created.p;
    expect(sub.id).toMatch(/^P\d+$/);
    expect(seen).toHaveLength(1);
    expect(seen[0].headers.get('content-encoding')).toBe('aes128gcm');
    const verification = await decrypt(seen[0].body, ua, uaPublic, secret);
    expect(verification).toMatchObject({ '@type': 'PushVerification', pushSubscriptionId: sub.id });

    // Nothing is pushed until the app proves it got the code.
    await deliver('Unverified');
    await flushPush();
    expect(seen).toHaveLength(1);
    const wrong = await jmap([['PushSubscription/set', { update: { [sub.id]: { verificationCode: 'nope' } } }, 'v']]);
    expect(wrong.responses[0][1].notUpdated[sub.id].type).toBe('invalidProperties');
    await jmap([['PushSubscription/set', { update: { [sub.id]: { verificationCode: verification.verificationCode } } }, 'v']]);
    await flushPush();
    seen.length = 0;

    await deliver('Pushed');
    await flushPush();
    expect(seen.map((s) => s.url)).toEqual(['https://push.example.com/abc']);
    const change = await decrypt(seen[0].body, ua, uaPublic, secret);
    expect(change['@type']).toBe('StateChange');
    // Only the types the app asked for.
    expect(Object.keys(change.changed[account]).sort()).toEqual(['Email', 'EmailDelivery']);
    expect(change.changed[account].Email).toBe((await call('Email/get', { ids: [] })).state);

    // A change made by the app itself is pushed too, but isn't a delivery.
    seen.length = 0;
    const [id] = await idsIn('inbox');
    await call('Email/set', { update: { [id]: { 'keywords/$seen': true } } });
    await flushPush();
    expect(Object.keys((await decrypt(seen[0].body, ua, uaPublic, secret)).changed[account])).toEqual(['Email']);

    const list = await jmap([['PushSubscription/get', { ids: null }, 'g']]);
    expect(list.responses[0][1].list).toEqual([expect.objectContaining({ id: sub.id, deviceClientId: 'phone', url: null, keys: null })]);

    // The push service says the subscription is gone: it's dropped.
    vi.stubGlobal('fetch', async () => new Response(null, { status: 410 }));
    await deliver('Gone');
    await flushPush();
    expect(all('SELECT id FROM jmap_push')).toEqual([]);
  });

  it('streams changes over EventSource', async () => {
    const res = await h.app.request('/jmap/eventsource?types=*&closeafter=no&ping=0', { headers: auth() });
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toMatch(/^event: state\ndata: /);
    expect(JSON.parse(first.split('data: ')[1]).changed[account].Email).toBe((await call('Email/get', { ids: [] })).state);

    await deliver('Live');
    await flushPush();
    const next = new TextDecoder().decode((await reader.read()).value);
    expect(JSON.parse(next.split('data: ')[1]).changed[account]).toHaveProperty('EmailDelivery');
    await reader.cancel();

    // Long polling: wait for the next change, then end the response.
    const poll = await h.app.request('/jmap/eventsource?types=Email&closeafter=state&ping=0', { headers: auth() });
    await deliver('Long poll');
    await flushPush();
    const text = await poll.text();
    expect(text.match(/event: state/g)).toHaveLength(1);
    expect(Object.keys(JSON.parse(text.split('data: ')[1]).changed[account])).toEqual(['Email']);
  });
});

describe('other people’s mail', () => {
  it('stays out of reach', async () => {
    const bob = await createUser({ email: 'bob@wren.test', name: 'Bob', password: 'another long password' });
    run(`INSERT INTO api_keys (user_id, name, prefix, key_hash, scopes, created_at) VALUES (?, 'Bob phone', 'wren_bob', ?, 'mail', ?)`, [bob, sha256('wren_bobkey'), Date.now()]);
    const bobAuth = basic('bob@wren.test', 'wren_bobkey');
    expect((await h.app.request('/jmap/session', { headers: basic('admin@wren.test', 'wren_bobkey') })).status).toBe(401);

    const mine = await idsIn('inbox');
    const req = async (methodCalls: unknown[]) =>
      (await (await h.app.request('/jmap/api', { method: 'POST', headers: { ...bobAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ using: USING, methodCalls }) })).json()) as any;
    const asAccount = await req([['Email/get', { accountId: account, ids: mine }, 'a']]);
    expect(asAccount.methodResponses[0][1].type).toBe('accountNotFound');
    const own = await req([
      ['Email/get', { accountId: `u${bob}`, ids: mine }, 'b'],
      ['Email/set', { accountId: `u${bob}`, update: { [mine[0]]: { 'keywords/$flagged': true } }, destroy: [mine[0]] }, 'c'],
    ]);
    expect(own.methodResponses[0][1]).toMatchObject({ list: [], notFound: mine });
    expect(own.methodResponses[1][1].notUpdated[mine[0]].type).toBe('notFound');
    expect(own.methodResponses[1][1].notDestroyed[mine[0]].type).toBe('notFound');

    const [blob] = (await call('Email/get', { ids: [mine[0]], properties: ['blobId'] })).list.map((e: any) => e.blobId);
    expect((await h.app.request(`/jmap/download/u${bob}/${blob}/x.eml`, { headers: bobAuth })).status).toBe(404);
    expect((await h.app.request(`/jmap/download/${account}/${blob}/x.eml`, { headers: bobAuth })).status).toBe(404);
  });
});

describe('shared mailboxes', () => {
  let box: number;
  let shared: string;
  let bob: number;
  const bobAuth = () => basic('bob@wren.test', 'wren_bobkey');
  const bobJmap = async (methodCalls: unknown[]) =>
    ((await (await h.app.request('/jmap/api', { method: 'POST', headers: { ...bobAuth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ using: USING, methodCalls }) })).json()) as any)
      .methodResponses as [string, any, string][];
  const sessionOf = async (headers: Record<string, string>) => (await (await h.app.request('/jmap/session', { headers })).json()) as any;
  const toSupport = async (subject: string) => {
    const { raw } = await buildMime({ from: { address: 'client@example.org', name: 'Client' }, to: [{ address: 'support@wren.test' }], subject, text: 'Please help' });
    await ingest(raw, { rcptTo: ['support@wren.test'], source: 'test' });
  };
  const setMembers = (members: { userId: number; canSend: boolean }[]) => {
    h.as('admin');
    return h.call('PUT', `/api/admin/shared-mailboxes/${box}`, { members });
  };

  beforeAll(async () => {
    bob = get<{ id: number }>(`SELECT id FROM users WHERE email = 'bob@wren.test'`)!.id;
    h.as('admin');
    const created = await h.call('POST', '/api/admin/shared-mailboxes', { address: 'support@wren.test', name: 'Support', members: [{ userId, canSend: true }] });
    box = created.body.mailbox.id;
    shared = `u${box}`;
    await toSupport('Where is my order?');
  });

  it('shows up as another account, only for its members', async () => {
    const mine = await sessionOf(auth());
    expect(mine.accounts[shared]).toMatchObject({ name: 'support@wren.test', isPersonal: false, isReadOnly: false });
    expect(mine.accounts[shared].accountCapabilities['https://github.com/genisis-lab/mail/jmap']).toMatchObject({ canSend: true, unsubscribe: true });
    expect(Object.keys(mine.accounts[shared].accountCapabilities).sort()).toEqual([SNOOZE, 'https://github.com/genisis-lab/mail/jmap', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission']);
    expect(mine.primaryAccounts['urn:ietf:params:jmap:mail']).toBe(account);
    expect((await sessionOf(bobAuth())).accounts[shared]).toBeUndefined();

    // Its mail is its own, apart from the person's.
    const { ids } = await call('Email/query', { accountId: shared, filter: { inMailbox: 'inbox' } });
    expect(ids).toHaveLength(1);
    expect((await call('Email/get', { accountId: shared, ids, properties: ['subject', 'mailboxIds'] })).list[0]).toMatchObject({ subject: 'Where is my order?', mailboxIds: { inbox: true } });
    expect((await call('Email/get', { ids, properties: ['subject'] })).notFound).toEqual(ids);
    expect((await call('Mailbox/get', { accountId: shared, ids: ['inbox'] })).list[0]).toMatchObject({ totalEmails: 1, unreadEmails: 1 });
    // No quota, vacation reply, contacts or PGP key backup of its own.
    const { responses } = await jmap(
      [
        ['Quota/get', { accountId: shared, ids: null }, 'q'],
        ['ContactCard/query', { accountId: shared }, 'c'],
        ['PgpBackup/get', { accountId: shared, ids: null }, 'p'],
      ],
      [...USING, 'urn:ietf:params:jmap:contacts', 'https://github.com/genisis-lab/mail/jmap'],
    );
    expect(responses.map((r) => r[1].type)).toEqual(['accountNotSupportedByMethod', 'accountNotSupportedByMethod', 'accountNotSupportedByMethod']);
  });

  it('keeps everyone else out, whatever they ask for', async () => {
    const [id] = (await call('Email/query', { accountId: shared })).ids;
    const state = (await call('Email/get', { accountId: shared, ids: [] })).state;
    const refused = await bobJmap([
      ['Email/get', { accountId: shared, ids: [id] }, 'a'],
      ['Email/set', { accountId: shared, update: { [id]: { 'keywords/$flagged': true } } }, 'b'],
      ['Email/changes', { accountId: shared, sinceState: state }, 'c'],
      ['Email/queryChanges', { accountId: shared, sinceQueryState: state }, 'd'],
      ['Mailbox/get', { accountId: shared, ids: null }, 'e'],
    ]);
    expect(refused.map(([n, r]) => [n, r.type])).toEqual(Array(5).fill(['error', 'accountNotFound']));
    expect(get<{ s: number }>('SELECT is_starred AS s FROM messages WHERE id = ?', [Number(/^M(\d+)/.exec(id)![1])])!.s).toBe(0);

    const blob = (await call('Email/get', { accountId: shared, ids: [id], properties: ['blobId'] })).list[0].blobId;
    expect((await h.app.request(`/jmap/download/${shared}/${blob}/x.eml`, { headers: auth() })).status).toBe(200);
    expect((await h.app.request(`/jmap/download/${shared}/${blob}/x.eml`, { headers: auth() })).headers.get('Cache-Control')).toBe('no-store');
    expect((await h.app.request(`/jmap/download/${shared}/${blob}/x.eml`, { headers: bobAuth() })).status).toBe(404);
    // Not through the member's own account either.
    expect((await h.app.request(`/jmap/download/${account}/${blob}/x.eml`, { headers: auth() })).status).toBe(404);
    expect((await h.app.request(`/jmap/upload/${shared}/`, { method: 'POST', headers: { ...bobAuth(), 'Content-Type': 'text/plain' }, body: 'x' })).status).toBe(404);
  });

  it('keeps its own change log, which the web app’s changes reach', async () => {
    const state = (await call('Email/get', { accountId: shared, ids: [] })).state;
    const own = (await call('Email/get', { ids: [] })).state;
    await toSupport('Refund please');
    const changes = await call('Email/changes', { accountId: shared, sinceState: state });
    expect(changes.created).toHaveLength(1);
    expect((await call('Email/get', { ids: [] })).state).toBe(own);

    const threadId = get<{ thread_id: number }>(`SELECT thread_id FROM messages WHERE subject = 'Refund please'`)!.thread_id;
    h.as('admin');
    expect((await h.call('POST', '/api/mail/threads/actions', { threadIds: [threadId], action: { type: 'star' } }, { 'X-Wren-Mailbox': String(box) })).status).toBe(200);
    expect((await call('Email/changes', { accountId: shared, sinceState: changes.newState })).updated).toEqual(changes.created);
  });

  it('sends from the shared mailbox’s own addresses, recording who sent it', async () => {
    const identities = (await call('Identity/get', { accountId: shared, ids: null })).list;
    expect(identities.map((i: any) => i.email)).toEqual(['support@wren.test']);
    const { responses } = await jmap([
      [
        'Email/set',
        {
          accountId: shared,
          create: { d: { mailboxIds: { drafts: true }, from: [{ email: 'support@wren.test' }], to: [{ email: 'client@example.org' }], subject: 'Your order', textBody: [{ partId: '1', type: 'text/plain' }], bodyValues: { '1': { value: 'It ships today.' } } } },
        },
        'd',
      ],
      ['EmailSubmission/set', { accountId: shared, create: { s: { identityId: identities[0].id, emailId: '#d' } } }, 's'],
    ]);
    expect(responses[1][1].created.s).toMatchObject({ undoStatus: 'final' });
    expect(get<any>(`SELECT user_id, from_addr, sent_by FROM messages WHERE subject = 'Your order'`)).toEqual({ user_id: box, from_addr: 'support@wren.test', sent_by: userId });
    expect((await outbox('user')).find((j) => j.subject === 'Your order')!.mail_from).toBe('support@wren.test');

    // Not as the member's own address, nor with their own identity.
    const asMe = await call('Email/set', { accountId: shared, create: { x: { mailboxIds: { drafts: true }, from: [{ email: 'admin@wren.test' }], subject: 'Hmm' } } });
    expect(asMe.notCreated.x.description).toMatch(/can't send as/);
    const mine = (await call('Identity/get', { ids: null })).list[0].id;
    const draft = (await call('Email/set', { accountId: shared, create: { y: { mailboxIds: { drafts: true }, to: [{ email: 'client@example.org' }], subject: 'Hmm' } } })).created.y.id;
    expect((await call('EmailSubmission/set', { accountId: shared, create: { s: { identityId: mine, emailId: draft } } })).notCreated.s.properties).toEqual(['identityId']);
  });

  it('lets members without send permission read and draft, but not send', async () => {
    await setMembers([
      { userId, canSend: true },
      { userId: bob, canSend: false },
    ]);
    expect((await sessionOf(bobAuth())).accounts[shared]).toMatchObject({ isPersonal: false, isReadOnly: false });
    // Apps hide Reply and New Message there, rather than finding out when sending fails.
    expect((await sessionOf(bobAuth())).accounts[shared].accountCapabilities['https://github.com/genisis-lab/mail/jmap']).toMatchObject({ canSend: false, unsubscribe: true });
    const identity = (await call('Identity/get', { accountId: shared, ids: null })).list[0].id;
    const res = await bobJmap([
      ['Email/query', { accountId: shared, filter: { inMailbox: 'inbox' } }, 'q'],
      ['Email/set', { accountId: shared, create: { d: { mailboxIds: { drafts: true }, to: [{ email: 'client@example.org' }], subject: 'From Bob' } } }, 'd'],
      ['EmailSubmission/set', { accountId: shared, create: { s: { identityId: identity, emailId: '#d' } } }, 's'],
    ]);
    expect(res[0][1].ids.length).toBeGreaterThan(0);
    expect(res[1][1].created.d.id).toMatch(/^M/);
    expect(res[2][1].notCreated.s.type).toBe('forbiddenToSend');
  });

  it('stops everything, push included, the moment a member is removed', async () => {
    const seen: { url: string; body: any }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen.push({ url, body: JSON.parse(new TextDecoder().decode(init.body as Uint8Array)) });
      return new Response(null, { status: 201 });
    });
    run(
      `INSERT INTO jmap_push (user_id, key_id, device_client_id, url, verification_code, verified, expires_at, created_at)
       VALUES (?, (SELECT id FROM api_keys WHERE user_id = ?), 'bob-tablet', 'https://push.example.com/bob-shared', 'x', 1, ?, ?)`,
      [bob, bob, Date.now() + 86_400_000, Date.now()],
    );
    await flushPush();
    const reader = (await h.app.request('/jmap/eventsource?types=*&closeafter=no&ping=0', { headers: bobAuth() })).body!.getReader();
    const first = JSON.parse(new TextDecoder().decode((await reader.read()).value).split('data: ')[1]);
    expect(Object.keys(first.changed).sort()).toEqual([`u${bob}`, shared].sort());
    seen.length = 0;
    await toSupport('Still there?');
    await flushPush();
    expect(seen.map((s) => [s.url, Object.keys(s.body.changed)])).toEqual([['https://push.example.com/bob-shared', [shared]]]);
    expect(Object.keys(JSON.parse(new TextDecoder().decode((await reader.read()).value).split('data: ')[1]).changed)).toEqual([shared]);

    await setMembers([{ userId, canSend: true }]);
    expect((await sessionOf(bobAuth())).accounts[shared]).toBeUndefined();
    expect((await bobJmap([['Email/query', { accountId: shared }, 'q']]))[0][1].type).toBe('accountNotFound');
    seen.length = 0;
    await toSupport('Anyone?');
    await flushPush();
    expect(seen).toEqual([]);
    const next = await Promise.race([reader.read().then(() => 'an event'), new Promise((done) => setTimeout(() => done('nothing'), 200))]);
    expect(next).toBe('nothing');
    await reader.cancel();
    run(`DELETE FROM jmap_push WHERE device_client_id = 'bob-tablet'`);
  });
});

describe('scheduled send', () => {
  const draft = async (subject: string) =>
    (await call('Email/set', { create: { d: { mailboxIds: { drafts: true }, from: [{ email: 'admin@wren.test' }], to: [{ email: 'grace@example.com' }], subject, textBody: [{ partId: '1', type: 'text/plain' }], bodyValues: { '1': { value: 'Later' } } } } }))
      .created.d.id as string;
  const submit = async (emailId: string, parameters: Record<string, string>) => {
    const identityId = (await call('Identity/get', { ids: null })).list.find((i: any) => i.email === 'admin@wren.test').id;
    return call('EmailSubmission/set', { create: { s: { identityId, emailId, envelope: { mailFrom: { email: 'admin@wren.test', parameters }, rcptTo: [{ email: 'grace@example.com' }] } } } });
  };
  const scheduled = async () => {
    h.as('admin');
    return (await h.call('GET', '/api/mail/threads?view=scheduled')).body.threads.map((t: any) => t.subject);
  };

  it('tells apps how far ahead they can schedule', async () => {
    const s = (await (await h.app.request('/jmap/session', { headers: auth() })).json()) as any;
    const sub = s.accounts[account].accountCapabilities['urn:ietf:params:jmap:submission'];
    expect(sub.maxDelayedSend).toBe(365 * 86_400);
    expect(sub.submissionExtensions.FUTURERELEASE).toEqual([String(365 * 86_400), expect.stringMatching(/Z$/)]);
  });

  it('holds a message until HOLDUNTIL, in the web app’s Scheduled folder, until it is cancelled', async () => {
    const at = new Date(Date.now() + 2 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const id = await draft('See you tomorrow');
    const sub = (await submit(id, { HOLDUNTIL: at })).created.s;
    expect(sub).toMatchObject({ undoStatus: 'pending', sendAt: at });
    expect(get<any>(`SELECT folder, status, is_scheduled, send_at FROM messages WHERE subject = 'See you tomorrow'`)).toEqual({ folder: 'sent', status: 'queued', is_scheduled: 1, send_at: Date.parse(at) });
    expect(await scheduled()).toEqual(['See you tomorrow']);
    expect((await call('EmailSubmission/get', { ids: [sub.id] })).list[0]).toMatchObject({ undoStatus: 'pending', sendAt: at });

    expect((await call('EmailSubmission/set', { update: { [sub.id]: { undoStatus: 'canceled' } } })).updated).toEqual({ [sub.id]: null });
    expect((await call('EmailSubmission/get', { ids: [sub.id] })).list[0].undoStatus).toBe('canceled');
    expect((await call('Email/get', { ids: [id], properties: ['mailboxIds'] })).list[0].mailboxIds).toEqual({ drafts: true });
    expect(await scheduled()).toEqual([]);
    expect(get<{ status: string }>(`SELECT status FROM outbox WHERE subject = 'See you tomorrow'`)!.status).toBe('cancelled');
  });

  it('does not let a cancelled submission cancel a later send of the same draft', async () => {
    const id = await draft('Rescheduled safely');
    const first = (await submit(id, { HOLDFOR: '3600' })).created.s;
    await call('EmailSubmission/set', { update: { [first.id]: { undoStatus: 'canceled' } } });
    const second = (await submit(id, { HOLDFOR: '7200' })).created.s;
    expect(second.id).not.toBe(first.id);
    await call('EmailSubmission/set', { update: { [first.id]: { undoStatus: 'canceled' } } });
    expect((await call('EmailSubmission/get', { ids: [second.id] })).list[0].undoStatus).toBe('pending');
    expect(get<any>('SELECT status FROM outbox WHERE id = ?', [Number(second.id.slice(1))]).status).toBe('queued');
    const current = (await call('Email/query', { filter: { text: 'Rescheduled safely' } })).ids[0];
    const snooze = await jmap([['Email/set', { accountId: account, update: { [current]: { mailboxIds: { snoozed: true }, snoozed: { until: new Date(Date.now() + 3600_000).toISOString() } } } }, 's']], [...USING, SNOOZE]);
    expect(snooze.responses[0][1].notUpdated[current].type).toBe('invalidProperties');
    await call('EmailSubmission/set', { update: { [second.id]: { undoStatus: 'canceled' } } });
  });

  it('takes HOLDFOR, refuses holds it can’t keep, and still sends right away without one', async () => {
    const id = await draft('In an hour');
    const before = Date.now();
    // Parameter names are case-insensitive, as in SMTP.
    const sub = (await submit(id, { holdfor: '3600' })).created.s;
    expect(sub.undoStatus).toBe('pending');
    expect(Date.parse(sub.sendAt) - before).toBeGreaterThanOrEqual(3_599_000);
    expect(Date.parse(sub.sendAt) - before).toBeLessThan(3_610_000);
    expect(await scheduled()).toEqual(['In an hour']);
    // Cancelled in the web app instead.
    expect((await h.call('POST', `/api/compose/messages/${Number(/^M(\d+)/.exec(id)![1])}/cancel`)).status).toBe(200);
    expect((await call('EmailSubmission/get', { ids: [sub.id] })).list[0].undoStatus).toBe('canceled');

    for (const parameters of [{ HOLDFOR: String(366 * 86_400) }, { HOLDFOR: '60', HOLDUNTIL: new Date().toISOString() }, { HOLDUNTIL: 'tomorrow' }, { HOLDFOR: '-5' }] as Record<string, string>[]) {
      expect((await submit(id, parameters)).notCreated.s).toMatchObject({ type: 'invalidProperties', properties: ['envelope'] });
    }
    expect((await submit(id, {})).created.s.undoStatus).toBe('final');
  });
});

describe('snooze', () => {
  const withSnooze = async (name: string, args: Record<string, unknown>) => {
    const { responses } = await jmap([[name, { accountId: account, ...args }, 'c']], [...USING, SNOOZE]);
    if (responses[0][0] === 'error') throw new Error(`${name}: ${JSON.stringify(responses[0][1])}`);
    return responses[0][1];
  };
  const inHours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const counts = async () => Object.fromEntries((await call('Mailbox/get', { ids: ['inbox', 'snoozed'] })).list.map((b: any) => [b.id, b.totalEmails]));
  let id: string;
  let dbId: number;

  beforeAll(async () => {
    await deliver('Snooze me');
    [id] = (await call('Email/query', { filter: { subject: 'Snooze me' } })).ids;
    dbId = Number(/^M(\d+)/.exec(id)![1]);
  });

  it('snoozes, moves and wakes with Fastmail’s snoozed property, shown in the Snoozed mailbox', async () => {
    const before = await counts();
    // Only apps that use the extension have the property.
    expect((await jmap([['Email/get', { accountId: account, ids: [id], properties: ['snoozed'] }, 'g']])).responses[0][1].type).toBe('invalidArguments');

    const until = inHours(3);
    expect((await withSnooze('Email/set', { update: { [id]: { 'mailboxIds/inbox': null, 'mailboxIds/snoozed': true, snoozed: { until } } } })).updated).toEqual({ [id]: null });
    expect((await withSnooze('Email/get', { ids: [id], properties: ['mailboxIds', 'snoozed'] })).list[0]).toEqual({ id, mailboxIds: { snoozed: true }, snoozed: { until, moveToMailboxId: 'inbox' } });
    expect(get<any>('SELECT folder, snoozed_until FROM messages WHERE id = ?', [dbId])).toEqual({ folder: 'inbox', snoozed_until: Date.parse(until) });
    expect(await counts()).toEqual({ inbox: before.inbox - 1, snoozed: before.snoozed + 1 });
    expect(await idsIn('snoozed')).toEqual([id]);
    h.as('admin');
    expect((await h.call('GET', '/api/mail/threads?view=snoozed')).body.threads.map((t: any) => t.subject)).toEqual(['Snooze me']);

    // A new time is a change every app hears about.
    const state = (await call('Email/get', { ids: [] })).state;
    const later = inHours(5);
    await withSnooze('Email/set', { update: { [id]: { 'snoozed/until': later } } });
    expect((await call('Email/changes', { sinceState: state })).updated).toEqual([id]);
    expect(get<{ t: number }>('SELECT snoozed_until AS t FROM messages WHERE id = ?', [dbId])!.t).toBe(Date.parse(later));

    await withSnooze('Email/set', { update: { [id]: { snoozed: null, 'mailboxIds/snoozed': null, 'mailboxIds/inbox': true } } });
    expect((await withSnooze('Email/get', { ids: [id], properties: ['mailboxIds', 'snoozed'] })).list[0]).toMatchObject({ mailboxIds: { inbox: true }, snoozed: null });
    expect(await counts()).toEqual(before);
  });

  it('keeps the property and the Snoozed mailbox together, and only wakes into the Inbox', async () => {
    const until = inHours(1);
    for (const patch of [
      { snoozed: { until } },
      { 'mailboxIds/snoozed': true },
      { mailboxIds: { snoozed: true, inbox: true }, snoozed: { until } },
      { mailboxIds: { snoozed: true }, snoozed: { until, moveToMailboxId: 'archive' } },
      { mailboxIds: { snoozed: true }, snoozed: { until, setByMailboxId: 'inbox' } },
      { mailboxIds: { snoozed: true }, snoozed: { until: 'soon' } },
    ]) {
      expect((await withSnooze('Email/set', { update: { [id]: patch } })).notUpdated[id].type).toBe('invalidProperties');
    }
    expect(get<any>('SELECT folder, snoozed_until FROM messages WHERE id = ?', [dbId])).toEqual({ folder: 'inbox', snoozed_until: null });
    // Apps without the extension can't snooze.
    expect((await call('Email/set', { update: { [id]: { snoozed: { until } } } })).notUpdated[id].type).toBe('invalidProperties');
  });

  it('shows the web app’s snooze, wakes when any app moves it out, and wakes on time', async () => {
    const threadId = get<{ thread_id: number }>('SELECT thread_id FROM messages WHERE id = ?', [dbId])!.thread_id;
    const until = Date.now() + 3_600_000;
    h.as('admin');
    expect((await h.call('POST', '/api/mail/threads/actions', { threadIds: [threadId], action: { type: 'snooze', until } })).status).toBe(200);
    const got = (await withSnooze('Email/get', { ids: [id], properties: ['mailboxIds', 'snoozed'] })).list[0];
    expect(got.mailboxIds).toEqual({ snoozed: true });
    expect(Date.parse(got.snoozed.until)).toBe(Math.floor(until / 1000) * 1000);

    // An app that doesn't know about snooze wakes it by moving it.
    await call('Email/set', { update: { [id]: { mailboxIds: { archive: true } } } });
    expect(get<any>('SELECT folder, snoozed_until FROM messages WHERE id = ?', [dbId])).toEqual({ folder: 'archive', snoozed_until: null });

    // Snoozed from an app, it comes back to the Inbox, unread, when its time comes (server-side, as always).
    await withSnooze('Email/set', { update: { [id]: { mailboxIds: { snoozed: true }, snoozed: { until: inHours(1) }, 'keywords/$seen': true } } });
    run('UPDATE messages SET snoozed_until = ? WHERE id = ?', [Date.now() - 1000, dbId]);
    expect(wakeSnoozed()).toBe(1);
    expect((await call('Email/get', { ids: [id], properties: ['mailboxIds', 'keywords'] })).list[0]).toMatchObject({ mailboxIds: { inbox: true }, keywords: {} });
  });
});

describe('turning it off for one person', () => {
  it('locks out only them, until it is turned back on', async () => {
    const bob = get<{ id: number }>(`SELECT id FROM users WHERE email = 'bob@wren.test'`)!.id;
    const bobAuth = basic('bob@wren.test', 'wren_bobkey');
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      seen.push(url);
      return new Response(null, { status: 201 });
    });
    run(
      `INSERT INTO jmap_push (user_id, key_id, device_client_id, url, verification_code, verified, expires_at, created_at)
       VALUES (?, (SELECT id FROM api_keys WHERE user_id = ?), 'bob-phone', 'https://push.example.com/bob', 'x', 1, ?, ?)`,
      [bob, bob, Date.now() + 86_400_000, Date.now()],
    );
    const toBob = async (subject: string) => {
      const { raw } = await buildMime({ from: { address: 'grace@example.com', name: 'Grace' }, to: [{ address: 'bob@wren.test' }], subject, text: 'Hi Bob' });
      await ingest(raw, { rcptTo: ['bob@wren.test'], source: 'test' });
      await flushPush();
    };
    await toBob('Before');
    expect(seen).toEqual(['https://push.example.com/bob']);
    const stream = (await h.app.request('/jmap/eventsource?types=*&closeafter=no&ping=0', { headers: bobAuth })).body!.getReader();
    expect(new TextDecoder().decode((await stream.read()).value)).toMatch(/^event: state/);

    h.as('admin');
    expect((await h.call('PUT', `/api/admin/users/${bob}`, { mailApps: false })).status).toBe(200);
    // Their open stream ends, their app password stops working, and nothing is pushed to them.
    expect((await stream.read()).done).toBe(true);
    run(`UPDATE api_keys SET last_used_at = 1000 WHERE user_id = ? AND name = 'Bob phone'`, [bob]);
    const refused = await h.app.request('/jmap/session', { headers: bobAuth });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as any).detail).toMatch(/administrator turned off mail apps/);
    // A refused app isn't "using" its password, so the admin's page doesn't say it was just used.
    expect(get<{ t: number }>(`SELECT last_used_at AS t FROM api_keys WHERE user_id = ? AND name = 'Bob phone'`, [bob])!.t).toBe(1000);
    seen.length = 0;
    await toBob('While off');
    expect(seen).toEqual([]);
    // Everyone else carries on.
    expect((await h.app.request('/jmap/session', { headers: auth() })).status).toBe(200);

    // The admin sees it on their page and in the list.
    const detail = (await h.call('GET', `/api/admin/users/${bob}/detail`)).body;
    expect(detail.mailApps).toMatchObject({ enabled: true, allowed: false, passwords: [expect.objectContaining({ name: 'Bob phone' })] });
    const listed = (await h.call('GET', '/api/admin/users')).body.users;
    expect(listed.find((u: any) => u.id === bob).mailAppsBlocked).toBe(true);
    expect(listed.find((u: any) => u.id === userId).mailAppsBlocked).toBe(false);

    // Bob sees why, and can't make a new app password.
    await h.login('bob@wren.test', 'another long password', 'bob');
    expect((await h.call('GET', '/api/account/mail-apps')).body).toMatchObject({ enabled: true, blocked: true });
    const create = await h.call('POST', '/api/account/api-keys', { name: 'Tablet', scope: 'mail' });
    expect(create.status).toBe(403);
    expect(create.body.error).toMatch(/turned off mail apps/);
    // Sending keys are a different thing and still work.
    expect((await h.call('POST', '/api/account/api-keys', { name: 'Script' })).status).toBe(200);

    h.as('admin');
    await h.call('PUT', `/api/admin/users/${bob}`, { mailApps: true });
    expect((await h.app.request('/jmap/session', { headers: bobAuth })).status).toBe(200);
    await toBob('Back on');
    expect(seen).toEqual(['https://push.example.com/bob']);
    h.as('bob');
    expect((await h.call('GET', '/api/account/mail-apps')).body.blocked).toBe(false);
    h.as('admin');
  });

  it('ends their open streams however they lose access', async () => {
    const bob = get<{ id: number }>(`SELECT id FROM users WHERE email = 'bob@wren.test'`)!.id;
    const open = async () => {
      const reader = (await h.app.request('/jmap/eventsource?types=*&closeafter=no&ping=0', { headers: basic('bob@wren.test', 'wren_bobkey') })).body!.getReader();
      await reader.read();
      return reader;
    };
    /** Whether the stream has ended (rather than still waiting for events). */
    const ended = (r: ReadableStreamDefaultReader<Uint8Array>) => Promise.race([r.read().then((x) => x.done), new Promise((done) => setTimeout(() => done('still open'), 200))]);
    vi.stubGlobal('fetch', async () => new Response(null, { status: 201 }));
    h.as('admin');

    // Suspended from the Users list (bulk), then reactivated.
    let stream = await open();
    await flushPush();
    expect((await h.call('POST', '/api/admin/users/bulk', { ids: [bob], action: 'suspend' })).body.results[0].ok).toBe(true);
    expect(await ended(stream)).toBe(true);
    await h.call('POST', '/api/admin/users/bulk', { ids: [bob], action: 'activate' });

    // Blocked some other way (a restored backup, say): the next push closes the stream instead of sending to it.
    stream = await open();
    run('UPDATE users SET mail_apps_blocked = 1 WHERE id = ?', [bob]);
    const { raw } = await buildMime({ from: { address: 'grace@example.com', name: 'Grace' }, to: [{ address: 'bob@wren.test' }], subject: 'Quiet', text: 'x' });
    await ingest(raw, { rcptTo: ['bob@wren.test'], source: 'test' });
    await flushPush();
    expect(await ended(stream)).toBe(true);
    run('UPDATE users SET mail_apps_blocked = 0 WHERE id = ?', [bob]);
  });
});

describe('turning it off', () => {
  it('locks mail apps out again', async () => {
    h.as('admin');
    await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': false });
    expect((await h.app.request('/jmap/session', { headers: auth() })).status).toBe(404);
    expect((await h.app.request('/.well-known/jmap')).status).toBe(404);
  });
});
