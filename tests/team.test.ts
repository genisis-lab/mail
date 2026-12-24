import { beforeAll, expect, it } from 'vitest';
import { get } from '../src/server/db/index';
import { emailId, threadId } from '../src/server/jmap/ids';
import { getBlob } from '../src/server/mail/blobs';
import { buildMime } from '../src/server/mail/compose';
import { ingest } from '../src/server/mail/ingest';
import { createUser } from '../src/server/services/users';
import { harness } from './harness';

const h = harness();
const password = 'a very long password';
const wren = 'https://github.com/genisis-lab/mail/jmap';
const address = 'team@wren.test';
let ada: number, bob: number, box: number, key: string;

beforeAll(async () => {
  await h.setup();
  await h.login('admin@wren.test', password, 'ada');
  ada = get<any>("SELECT id FROM users WHERE email = 'admin@wren.test'").id;
  bob = await createUser({ name: 'Bob', email: 'bob@wren.test', password });
  await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': true });
  box = (await h.call('POST', '/api/admin/shared-mailboxes', {
    address, name: 'Team', members: [ada, bob].map((userId) => ({ userId, canSend: true })),
  })).body.mailbox.id;
  await h.login('bob@wren.test', password, 'bob');
  key = (await h.call('POST', '/api/account/api-keys', { name: 'Mac', scope: 'mail' })).body.key;
  h.as('ada');
});

async function receive(subject: string, inReplyTo?: string) {
  const { raw } = await buildMime({ from: { address: 'customer@example.org' }, to: [{ address }], subject, text: 'Hello', inReplyTo });
  await ingest(raw, { rcptTo: [address], source: 'test' });
  const m = get<any>('SELECT * FROM messages WHERE user_id = ? AND direction = ? ORDER BY id DESC LIMIT 1', [box, 'in']);
  const t = get<any>('SELECT * FROM threads WHERE id = ?', [m.thread_id]);
  return { m, thread: threadId(t), path: `/api/mail/threads/${t.id}/team` };
}

function web(method: string, path: string, body?: unknown) {
  return h.call(method, path, body, { 'X-Wren-Mailbox': String(box) });
}

async function mac(name: string, args: Record<string, unknown>, accountId = 'u' + box) {
  const r = await h.call('POST', '/jmap/api', {
    using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission', wren],
    methodCalls: [[name, { accountId, ...args }, 'a']],
  }, { Authorization: 'Bearer ' + key });
  return r.body.methodResponses[0][1];
}

it('shares assignment, notes and resolution across clients without putting notes into mail', async () => {
  const { m, thread, path } = await receive('A shipping question');
  const session = (await h.call('GET', '/jmap/session', undefined, { Authorization: 'Bearer ' + key })).body;
  expect(session.accounts['u' + box].accountCapabilities[wren].features).toContain('team');
  expect(session.accounts['u' + bob].accountCapabilities[wren].features).not.toContain('team');
  const assignment = await web('POST', path, { type: 'assign', memberId: bob });
  expect(assignment.body).toMatchObject({ assignedTo: bob, me: ada, resolved: false, notes: [] });
  expect((await mac('Team/get', { threadId: thread })).assignedTo).toBe(bob);
  expect((await web('GET', '/api/mail/threads')).body.threads[0].teamLabel).toBe('Bob');
  expect((await mac('Email/get', { ids: [emailId(m)], properties: ['teamLabel'] })).list[0].teamLabel).toBe('Bob');
  const secret = 'Internal shipment handling note';
  const update = (change: object) => mac('Team/update', { threadId: thread, change });
  expect((await update({ type: 'note', text: secret })).notes[0]).toMatchObject({ text: secret, author: 'Bob' });
  await update({ type: 'resolve', resolved: true });
  expect((await web('GET', path)).body).toMatchObject({ resolved: true, notes: [{ text: secret }] });
  expect(JSON.stringify((await web('GET', '/api/mail/threads/' + m.thread_id)).body)).not.toContain(secret);
  expect(JSON.stringify((await mac('Email/get', { ids: [emailId(m)] })).list)).not.toContain(secret);
  const reply = (await web('POST', '/api/compose/send', {
    replyToId: m.id, subject: 'Re: A shipping question', to: 'customer@example.org', text: 'We can help.',
  })).body;
  expect((await getBlob(get<any>('SELECT raw_blob FROM messages WHERE id = ?', [reply.id]).raw_blob)).toString()).not.toContain(secret);
  await receive('Re: A shipping question', m.message_id);
  expect((await web('GET', path)).body).toMatchObject({ resolved: false, assignedTo: bob });
  await web('POST', path, { type: 'resolve', resolved: true });
  expect((await update({ type: 'resolve', resolved: false })).resolved).toBe(false);
  expect((await update({ type: 'assign', memberId: null })).assignedTo).toBeNull();
});

it('holds another teammate’s reply as a draft until explicitly confirmed in either app', async () => {
  const { m } = await receive('Need help');
  const send = { subject: 'Re: Need help', to: 'customer@example.org', text: 'Here you go', replyToId: m.id };
  expect((await web('POST', '/api/compose/send', send)).status).toBe(200);
  const draft = (await mac('Email/set', { create: { d: {
    mailboxIds: { drafts: true }, inReplyTo: [m.message_id], to: [{ email: send.to }], subject: send.subject,
    textBody: [{ partId: 'text', type: 'text/plain' }], bodyValues: { text: { value: send.text } },
  } } })).created.d;
  const identityId = (await mac('Identity/get', {})).list[0].id;
  const submit = (confirmTeamReply: boolean) => mac('EmailSubmission/set', { create: { send: { emailId: draft.id, identityId, confirmTeamReply } } });
  const warning = (await submit(false)).notCreated.send;
  expect(warning.type).toBe('teamReply');
  expect(warning.description).toContain('Ada Admin');
  expect((await submit(true)).created.send.id).toBeTruthy();
  const conflict = await web('POST', '/api/compose/send', send);
  expect(conflict.status).toBe(409);
  expect(conflict.body).toMatchObject({ code: 'team_reply', error: expect.stringContaining('Bob'), draftId: expect.any(Number) });
  expect((await web('GET', '/api/compose/drafts/' + conflict.body.draftId)).status).toBe(200);
  expect((await web('POST', '/api/compose/send', { ...send, draftId: conflict.body.draftId, confirmTeamReply: true })).status).toBe(200);
});

it('rejects unrelated threads, invalid assignments and removed members', async () => {
  const { path, thread } = await receive('Who can read this?');
  expect((await h.call('GET', path)).status).toBe(403);
  expect((await mac('Team/get', { threadId: thread }, 'u' + bob)).type).toBe('accountNotSupportedByMethod');
  expect((await mac('Team/get', { threadId: thread + '0' })).type).toBe('notFound');
  const other = (await h.call('POST', '/api/compose/drafts', { subject: 'Personal' })).body;
  expect((await web('GET', '/api/mail/threads/' + other.threadId + '/team')).status).toBe(404);
  expect((await web('POST', path, { type: 'assign', memberId: 99999 })).status).toBe(400);
  expect((await web('POST', path, { type: 'note', text: '  ' })).status).toBe(400);
  expect((await web('POST', path, { type: 'assign', memberId: bob })).body.assignedTo).toBe(bob);
  await h.call('PUT', '/api/admin/shared-mailboxes/' + box, { members: [{ userId: ada, canSend: true }] });
  expect((await web('GET', path)).body.assignedTo).toBeNull();
  expect((await mac('Team/get', { threadId: thread })).type).toBe('accountNotFound');
  h.as('bob');
  expect((await web('GET', path)).status).toBe(403);
  h.as('ada');
});
