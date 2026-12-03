import { beforeAll, describe, expect, it } from 'vitest';
import { all, get, now, run } from '../src/server/db/index';
import { buildMime } from '../src/server/mail/compose';
import { ingest } from '../src/server/mail/ingest';
import { saveDraft, sendDraft } from '../src/server/mail/send';
import { purgeMessages } from '../src/server/mail/store';
import { emailId, threadId } from '../src/server/jmap/ids';
import { sha256 } from '../src/server/lib/crypto';
import { createUser, getPrefs } from '../src/server/services/users';
import { harness } from './harness';

/** What the Mac app does beyond reading mail: mute, report, block, send now, retry, saved replies, preferences. */
const h = harness();
const PW = 'a very long password';
const WREN = 'https://github.com/genisis-lab/mail/jmap';
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission', 'urn:ietf:params:jmap:vacationresponse', WREN];
let userId: number;
let account: string;
let key: string;
let shared: string;
let box: number;
let bobKey: string;

async function raw(k: string, calls: [string, Record<string, unknown>, string][], using = USING) {
  const res = await h.app.request('/jmap/api', { method: 'POST', headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ using, methodCalls: calls }) });
  return ((await res.json()) as any).methodResponses as [string, any, string][];
}
/** One method call on an account; returns [name, arguments] (name is "error" on a method error). */
async function call(name: string, args: Record<string, unknown>, acc = account, k = key) {
  return (await raw(k, [[name, { accountId: acc, ...args }, 'c']]))[0];
}

async function deliver(subject: string, from = 'grace@example.com', to = 'admin@wren.test') {
  const { raw: mime } = await buildMime({ from: { address: from, name: 'Grace' }, to: [{ address: to }], subject, text: 'Hello there' });
  await ingest(mime, { rcptTo: [to], source: 'test' });
  return get<any>('SELECT * FROM messages WHERE subject = ? ORDER BY id DESC', [subject])!;
}
const eid = (row: any) => emailId(get<any>('SELECT id, thread_id, created_at, jmap_rev FROM messages WHERE id = ?', [row.id])!);
const tid = (row: any) => threadId(get<any>('SELECT id, created_at FROM threads WHERE id = ?', [row.thread_id])!);

beforeAll(async () => {
  await h.setup();
  await h.login('admin@wren.test', PW, 'admin');
  userId = get<{ id: number }>(`SELECT id FROM users WHERE email = 'admin@wren.test'`)!.id;
  account = `u${userId}`;
  await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': true });
  await h.call('POST', '/api/admin/providers', { name: 'Log', type: 'log', isDefault: true, config: {} });
  key = (await h.call('POST', '/api/account/api-keys', { name: 'Mac', scope: 'mail' })).body.key;
  purgeMessages(all<{ id: number }>('SELECT id FROM messages').map((r) => r.id));
  // A shared mailbox the person may read but not send from.
  const bob = await createUser({ email: 'bob@wren.test', name: 'Bob', password: PW });
  bobKey = 'wren_bobkey';
  run(`INSERT INTO api_keys (user_id, name, prefix, key_hash, scopes, created_at) VALUES (?, 'Bob', 'wren_bob', ?, 'mail', ?)`, [bob, sha256(bobKey), Date.now()]);
  const created = await h.call('POST', '/api/admin/shared-mailboxes', { address: 'support@wren.test', name: 'Support', members: [{ userId, canSend: true }, { userId: bob, canSend: false }] });
  box = created.body.mailbox.id;
  shared = `u${box}`;
});

describe('Thread/act', () => {
  it('mutes, unmutes, files and merges conversations', async () => {
    const a = await deliver('Muted one');
    const b = await deliver('Second one');
    const [, r] = await call('Thread/act', { threadIds: [tid(a)], action: { type: 'mute' } });
    expect(r).toEqual({ accountId: account, changed: expect.any(Number) });
    expect(r.changed).toBeGreaterThan(0);
    expect(get<any>('SELECT muted FROM threads WHERE id = ?', [a.thread_id]).muted).toBe(1);
    await call('Thread/act', { threadIds: [tid(a)], action: { type: 'unmute' } });
    expect(get<any>('SELECT muted FROM threads WHERE id = ?', [a.thread_id]).muted).toBe(0);
    const [, c] = await call('Thread/act', { threadIds: [tid(b)], action: { type: 'category', category: 'promotions' } });
    expect(c.changed).toBeGreaterThan(0);
    await call('Thread/act', { threadIds: [tid(a), tid(b), 'T999999C1', 'nonsense'], action: { type: 'merge' } });
    expect(get<any>('SELECT COUNT(DISTINCT thread_id) AS n FROM messages WHERE id IN (?, ?)', [a.id, b.id]).n).toBe(1);
  });

  it('sets and cancels a follow-up on a conversation I wrote in', async () => {
    const d = await saveDraft(userId, { to: 'kim@example.com', subject: 'Chasing', html: '<p>x</p>' });
    await sendDraft(userId, d, { undoSeconds: 0 });
    const t = get<any>('SELECT t.id, t.created_at FROM threads t JOIN messages m ON m.thread_id = t.id WHERE m.id = ?', [d])!;
    const id = threadId(t);
    const at = new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    expect((await call('Thread/act', { threadIds: [id], action: { type: 'followUp', at } }))[1].changed).toBe(1);
    expect(get<any>('SELECT follow_up_at FROM threads WHERE id = ?', [t.id]).follow_up_at).toBeGreaterThan(Date.now());
    await call('Thread/act', { threadIds: [id], action: { type: 'cancelFollowUp' } });
    expect(get<any>('SELECT follow_up_at FROM threads WHERE id = ?', [t.id]).follow_up_at).toBeNull();
  });

  it('refuses bad arguments', async () => {
    const id = tid(await deliver('Args'));
    const bad = async (args: Record<string, unknown>) => {
      const [name, r] = await call('Thread/act', args);
      expect(name).toBe('error');
      expect(r.type).toBe('invalidArguments');
    };
    await bad({ threadIds: [], action: { type: 'mute' } });
    await bad({ threadIds: Array(501).fill(id), action: { type: 'mute' } });
    await bad({ threadIds: [id], action: { type: 'archive' } });
    await bad({ threadIds: [id], action: { type: 'category', category: 'spam' } });
    await bad({ threadIds: [id], action: { type: 'followUp', at: '2001-01-01T00:00:00Z' } });
    await bad({ threadIds: [id], action: 'mute' });
  });
});

describe('Email/reportPhishing and Sender/block', () => {
  it('moves the sender’s mail to Spam and tells the admins', async () => {
    const m = await deliver('Verify your account', 'scam@evil.example');
    const [, r] = await call('Email/reportPhishing', { emailId: eid(m) });
    expect(r).toEqual({ accountId: account, emailId: eid(m) });
    expect(get<any>('SELECT folder FROM messages WHERE id = ?', [m.id]).folder).toBe('spam');
    expect(get('SELECT 1 FROM audit_log WHERE action = ?', ['mail.phishing_reported'])).toBeTruthy();
  });

  it('only takes received mail, and a real email', async () => {
    const d = await saveDraft(userId, { to: 'kim@example.com', subject: 'Mine', html: '<p>x</p>' });
    await sendDraft(userId, d, { undoSeconds: 0 });
    expect((await call('Email/reportPhishing', { emailId: eid({ id: d }) }))[1].type).toBe('invalidArguments');
    expect((await call('Email/reportPhishing', { emailId: 'M999T1C1' }))[1].type).toBe('invalidArguments');
  });

  it('blocks a sender and moves their mail', async () => {
    const m = await deliver('Buy now', 'Pest@Spam.example');
    const [, r] = await call('Sender/block', { address: ' Pest@Spam.example ' });
    expect(r).toEqual({ accountId: account, address: 'pest@spam.example', moved: 1 });
    expect(get<any>('SELECT folder FROM messages WHERE id = ?', [m.id]).folder).toBe('spam');
    expect(get('SELECT 1 FROM blocked_senders WHERE user_id = ? AND pattern = ?', [userId, 'pest@spam.example'])).toBeTruthy();
    // A domain is blocked, with nothing to move by address.
    expect((await call('Sender/block', { address: 'junk.example' }))[1].moved).toBe(0);
    expect((await call('Sender/block', { address: 'x' }))[1].type).toBe('invalidArguments');
    expect((await call('Sender/block', {}))[1].type).toBe('invalidArguments');
  });
});

describe('EmailSubmission/sendNow, retry and PrivateLink/withdraw', () => {
  it('skips the undo wait, once', async () => {
    const d = await saveDraft(userId, { to: 'kim@example.com', subject: 'Hold on', html: '<p>x</p>' });
    await sendDraft(userId, d, { undoSeconds: 30 });
    const before = get<any>('SELECT send_at FROM messages WHERE id = ?', [d]).send_at;
    expect(before).toBeGreaterThan(now() + 20_000);
    const [, r] = await call('EmailSubmission/sendNow', { emailId: eid({ id: d }) });
    expect(r).toEqual({ accountId: account, emailId: eid({ id: d }) });
    expect(get<any>('SELECT send_at FROM messages WHERE id = ?', [d]).send_at).toBeLessThanOrEqual(now());
    // A draft was never waiting to send.
    const draft = await saveDraft(userId, { to: 'kim@example.com', subject: 'Still a draft', html: '<p>x</p>' });
    const [name, e] = await call('EmailSubmission/sendNow', { emailId: eid({ id: draft }) });
    expect(name).toBe('error');
    expect(e).toMatchObject({ type: 'invalidArguments', description: 'This message is no longer waiting to send' });
  });

  it('retries a failed send', async () => {
    run('UPDATE providers SET enabled = 0');
    const d = await saveDraft(userId, { to: 'someone@else.example', subject: 'Nowhere', html: '<p>x</p>' });
    await sendDraft(userId, d, { undoSeconds: 0 });
    run('UPDATE outbox SET next_attempt_at = 0 WHERE message_id = ?', [d]);
    const { processQueue } = await import('./harness');
    await processQueue();
    expect(get<any>('SELECT status FROM messages WHERE id = ?', [d]).status).toBe('failed');
    run('UPDATE providers SET enabled = 1');
    expect((await call('EmailSubmission/retry', { emailId: eid({ id: d }) }))[1]).toEqual({ accountId: account, emailId: eid({ id: d }) });
    expect(get<any>('SELECT status FROM outbox WHERE message_id = ? ORDER BY id DESC', [d]).status).toBe('queued');
    // Not failed any more: nothing to retry.
    expect((await call('EmailSubmission/retry', { emailId: eid({ id: d }) }))[1].type).toBe('invalidArguments');
  });

  it('withdraws a private link', async () => {
    const d = await saveDraft(userId, { to: 'kim@example.com', subject: 'Secret', html: '<p>x</p>' });
    await sendDraft(userId, d, { undoSeconds: 0 });
    run(`INSERT INTO private_links (user_id, message_id, days, token_hash, expires_at, created_at) VALUES (?, ?, 7, 'tokenhash', ?, ?)`, [userId, d, now() + 86_400_000, now()]);
    expect((await call('PrivateLink/withdraw', { emailId: eid({ id: d }) }))[1]).toEqual({ accountId: account, emailId: eid({ id: d }) });
    expect(get('SELECT 1 FROM private_links WHERE message_id = ?', [d])).toBeUndefined();
    expect((await call('PrivateLink/withdraw', { emailId: eid({ id: d }) }))[1].type).toBe('invalidArguments');
  });

  it('is refused in a shared mailbox the person can’t send from', async () => {
    const m = await deliver('Order', 'client@example.org', 'support@wren.test');
    const id = eid(m);
    for (const name of ['EmailSubmission/sendNow', 'EmailSubmission/retry', 'PrivateLink/withdraw']) {
      const [n, e] = await call(name, { emailId: id }, shared, bobKey);
      expect([n, e.type]).toEqual(['error', 'forbidden']);
    }
  });
});

describe('SavedReply', () => {
  it('creates, reads, updates and destroys', async () => {
    const [, c] = await call('SavedReply/set', { create: { a: { name: ' Thanks ', html: '<p>Thank you!</p>' }, b: { name: 'Away', html: '<p>Out</p>' } } });
    expect(c.created.a).toMatchObject({ name: 'Thanks', html: '<p>Thank you!</p>', updated: expect.stringMatching(/Z$/) });
    const id = c.created.a.id as string;
    expect(id).toMatch(/^\d+$/);
    const [, g] = await call('SavedReply/get', { ids: null });
    expect(g.list.map((r: any) => r.name)).toEqual(['Away', 'Thanks']);
    expect(g.state).toBe(c.newState);
    expect((await call('SavedReply/get', { ids: [id, '999'], properties: ['name'] }))[1]).toMatchObject({ list: [{ id, name: 'Thanks' }], notFound: ['999'] });
    const [, u] = await call('SavedReply/set', { update: { [id]: { html: '<p>Many thanks</p>' } } });
    expect(u.updated).toEqual({ [id]: null });
    expect(u.newState).not.toBe(u.oldState);
    expect(get<any>('SELECT name, html FROM saved_replies WHERE id = ?', [Number(id)])).toEqual({ name: 'Thanks', html: '<p>Many thanks</p>' });
    const [, d] = await call('SavedReply/set', { destroy: [id, '999'] });
    expect(d.destroyed).toEqual([id]);
    expect(d.notDestroyed['999'].type).toBe('notFound');
  });

  it('refuses bad names, html, the 200 limit and a stale state', async () => {
    const [, r] = await call('SavedReply/set', { create: { a: { name: '', html: 'x' }, b: { name: 'x'.repeat(81), html: 'x' }, c: { name: 'ok', html: '' }, d: { name: 'ok' }, e: { name: 'ok', html: 'x', extra: 1 } }, update: { nope: { name: 'x' } } });
    for (const k of ['a', 'b', 'c', 'd', 'e']) expect(r.notCreated[k].type).toBe('invalidProperties');
    expect(r.notUpdated.nope.type).toBe('notFound');
    const have = get<any>('SELECT COUNT(*) AS n FROM saved_replies WHERE user_id = ?', [userId]).n;
    for (let i = have; i < 200; i++) run('INSERT INTO saved_replies (user_id, name, html, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [userId, `r${i}`, 'x', now(), now()]);
    expect((await call('SavedReply/set', { create: { z: { name: 'one more', html: 'x' } } }))[1].notCreated.z.type).toBe('overQuota');
    const [name, e] = await call('SavedReply/set', { ifInState: 'stale', create: { z: { name: 'x', html: 'x' } } });
    expect([name, e.type]).toEqual(['error', 'stateMismatch']);
    run('DELETE FROM saved_replies WHERE user_id = ?', [userId]);
  });

  it('is for a personal account only', async () => {
    expect((await call('SavedReply/get', { ids: null }, shared))[1].type).toBe('accountNotSupportedByMethod');
    expect((await call('SavedReply/set', { create: {} }, shared))[1].type).toBe('accountNotSupportedByMethod');
  });
});

describe('Preferences', () => {
  it('shows and sets the settings the web has', async () => {
    const [, g] = await call('Preferences/get', { ids: ['singleton'] });
    expect(g.list[0]).toMatchObject({ undoSendSeconds: 5, showImages: 'ask', inboxTabs: true, senderPictures: true, forwardingTo: null, sendingPaused: false, retention: { trashDays: 30, spamDays: 30 } });
    const [, s] = await call('Preferences/set', { ifInState: g.state, update: { singleton: { undoSendSeconds: 12, showImages: 'always', inboxTabs: false, senderPictures: false } } });
    expect(s.updated).toEqual({ singleton: null });
    expect(getPrefs(userId)).toMatchObject({ undoSendSeconds: 12, showImages: 'always', inboxTabs: false, senderPictures: false });
    // Forwarding and a paused account are shown.
    await h.call('PUT', '/api/account/prefs', { forwarding: { enabled: true, to: 'me@elsewhere.example', keep: 'inbox' } });
    run('UPDATE users SET send_paused_at = ? WHERE id = ?', [now(), userId]);
    const [, g2] = await call('Preferences/get', { ids: null, properties: ['forwardingTo', 'sendingPaused'] });
    expect(g2.list[0]).toEqual({ id: 'singleton', forwardingTo: 'me@elsewhere.example', sendingPaused: true });
    run('UPDATE users SET send_paused_at = NULL WHERE id = ?', [userId]);
  });

  it('refuses read-only and invalid values', async () => {
    const set = async (patch: Record<string, unknown>) => (await call('Preferences/set', { update: { singleton: patch } }))[1].notUpdated.singleton;
    for (const k of ['forwardingTo', 'sendingPaused', 'retention']) expect((await set({ [k]: null })).properties).toEqual([k]);
    expect((await set({ undoSendSeconds: 31 })).type).toBe('invalidProperties');
    expect((await set({ undoSendSeconds: 2.5 })).type).toBe('invalidProperties');
    expect((await set({ showImages: 'never' })).type).toBe('invalidProperties');
    expect((await set({ inboxTabs: 'yes' })).type).toBe('invalidProperties');
    expect((await set({ senderPictures: 1 })).type).toBe('invalidProperties');
  });
});

describe('VacationResponse', () => {
  it('stores plain text, so the web shows no tags', async () => {
    const set = (patch: Record<string, unknown>) => call('VacationResponse/set', { update: { singleton: patch } });
    await set({ isEnabled: true, textBody: 'Back on Monday.\nThanks!' });
    expect(getPrefs(userId).vacation.message).toBe('Back on Monday.\nThanks!');
    await set({ htmlBody: '<p>Back <b>soon</b></p>' });
    const msg = getPrefs(userId).vacation.message;
    expect(msg).not.toContain('<');
    expect(msg).toContain('Back soon');
    // A message already stored as HTML still reads back.
    const prefs = getPrefs(userId);
    run('UPDATE users SET prefs = ? WHERE id = ?', [JSON.stringify({ ...prefs, vacation: { ...prefs.vacation, message: '<p>Old <b>html</b></p>' } }), userId]);
    expect((await call('VacationResponse/get', { ids: ['singleton'] }))[1].list[0]).toMatchObject({ textBody: expect.stringContaining('Old html'), htmlBody: '<p>Old <b>html</b></p>' });
  });

  it('has contactsOnly with Wren’s capability only', async () => {
    const set = (patch: Record<string, unknown>, using = USING) => raw(key, [['VacationResponse/set', { accountId: account, update: { singleton: patch } }, 'c']], using);
    expect((await set({ contactsOnly: true }))[0][1].updated).toEqual({ singleton: null });
    expect(getPrefs(userId).vacation.contactsOnly).toBe(true);
    expect((await call('VacationResponse/get', { ids: null }))[1].list[0].contactsOnly).toBe(true);
    const plain = USING.filter((u) => u !== WREN);
    expect((await set({ contactsOnly: false }, plain))[0][1].notUpdated.singleton.type).toBe('invalidProperties');
    const got = (await raw(key, [['VacationResponse/get', { accountId: account, ids: null }, 'c']], plain))[0][1];
    expect(got.list[0]).not.toHaveProperty('contactsOnly');
    expect(getPrefs(userId).vacation.contactsOnly).toBe(true);
  });
});
