import { beforeAll, expect, it } from 'vitest';
import { get, now, run } from '../src/server/db/index';
import { emailId, threadId } from '../src/server/jmap/ids';
import { ingest } from '../src/server/mail/ingest';
import { dueFollowUps } from '../src/server/mail/threads';
import { harness, processQueue } from './harness';

const h = harness();
const wren = 'https://github.com/genisis-lab/mail/jmap';
const core = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'];
const day = 86_400_000;
let accountId: string;
let key: string;

beforeAll(async () => {
  await h.setup();
  await h.login('admin@wren.test', 'a very long password');
  await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': true });
  await h.call('POST', '/api/admin/providers', { name: 'Log', type: 'log', isDefault: true, config: {} });
  key = (await h.call('POST', '/api/account/api-keys', { name: 'App', scope: 'mail' })).body.key;
  const session = (await h.call('GET', '/jmap/session', undefined, { Authorization: 'Bearer ' + key })).body;
  accountId = session.primaryAccounts[core[1]];
  expect(session.accounts[accountId].accountCapabilities[wren].features).toEqual(expect.arrayContaining(['pins', 'waiting']));
});

async function jmap(method: string, args: Record<string, unknown>, using = [...core, wren]) {
  const { body } = await h.call('POST', '/jmap/api', {
    using, methodCalls: [[method, { accountId, ...args }, 'a']],
  }, { Authorization: 'Bearer ' + key });
  return body.methodResponses[0][1];
}

async function receive(subject: string, id: number, replyTo?: string) {
  const raw = Buffer.from([
    'From: Grace <grace@ext.example>', 'To: admin@wren.test', 'Subject: ' + subject,
    'Message-ID: <waiting-' + id + '@ext.example>', 'Date: ' + new Date(now() + id * 1000).toUTCString(),
    ...(replyTo ? ['In-Reply-To: <' + replyTo + '>', 'References: <' + replyTo + '>'] : []),
    'Content-Type: text/plain', '', 'Hello!',
  ].join('\r\n'));
  await ingest(raw, { rcptTo: ['admin@wren.test'], source: 'test' });
}

const web = async (view: string) => (await h.call('GET', '/api/mail/threads?pageSize=10&view=' + view)).body.threads;
const act = (id: number, type: string) => h.call('POST', '/api/mail/threads/actions', { threadIds: [id], action: { type } });

it('pins across page boundaries in both clients without changing search order or folder membership', async () => {
  for (let n = 0; n < 12; n++) await receive('Sorting example ' + n, n);
  const oldest = get<any>("SELECT * FROM messages WHERE subject = 'Sorting example 0'")!;
  const id = emailId(oldest);
  const tid = threadId(get<any>('SELECT * FROM threads WHERE id = ?', [oldest.thread_id])!);
  const { state } = await jmap('Email/get', { ids: [id], properties: ['pinned'] });
  expect((await web('inbox')).map((t: any) => t.id)).not.toContain(oldest.thread_id);
  expect((await act(oldest.thread_id, 'pin')).body.changed).toBe(1);
  expect((await web('inbox'))[0]).toMatchObject({ pinned: true, id: oldest.thread_id });
  expect((await jmap('Email/changes', { sinceState: state })).updated).toContain(id);
  expect((await jmap('Email/get', { ids: [id], properties: ['pinned'] })).list).toEqual([{ id, pinned: true }]);
  const sort = [{ property: 'pinned', isAscending: false }, { property: 'receivedAt', isAscending: false }];
  const query = { filter: { inMailbox: 'inbox' }, limit: 1, collapseThreads: true, sort };
  expect((await jmap('Email/query', query)).ids).toEqual([id]);
  expect((await jmap('Email/query', query, core)).type).toBe('unsupportedSort');
  expect((await jmap('Email/query', { ...query, sort: [sort[1]] })).ids).not.toContain(id);
  expect((await h.call('GET', '/api/mail/threads?q=Sorting')).body.threads[0].id).not.toBe(oldest.thread_id);
  await act(oldest.thread_id, 'archive');
  expect((await jmap('Email/query', query)).ids).not.toContain(id);
  await act(oldest.thread_id, 'inbox');
  expect((await jmap('Thread/act', { threadIds: [tid], action: { type: 'unpin' } })).changed).toBe(1);
  expect((await web('inbox'))[0].id).not.toBe(oldest.thread_id);
});

it('shows upcoming reminders soonest first, keeps overdue ones at the top, then removes them on reply or Done', async () => {
  const to = 'grace@ext.example';
  const later = now() + 5 * day;
  const earlier = now() + day;
  const sent = await h.call('POST', '/api/compose/send', { to, subject: 'One', html: 'Hello', followUpAt: later });
  expect(sent.status).toBe(200);
  const created = await jmap('Email/set', { create: { d: { mailboxIds: { drafts: true }, to: [{ email: to }], subject: 'Two' } } });
  const identityId = (await jmap('Identity/get', { ids: null })).list[0].id;
  const submit = (at: number) => jmap('EmailSubmission/set', { create: { s: { identityId, emailId: created.created.d.id, followUpAt: new Date(at).toISOString() } } });
  expect((await submit(now() - day)).notCreated.s.properties).toEqual(['followUpAt']);
  expect((await submit(earlier)).created.s).toBeDefined();
  expect(await web('waiting')).toHaveLength(0);
  run("UPDATE outbox SET next_attempt_at = 0 WHERE status = 'queued'");
  await processQueue();
  const one = get<any>('SELECT * FROM messages WHERE id = ?', [sent.body.id])!;
  const two = get<any>("SELECT * FROM messages WHERE subject = 'Two'")!;
  const query = { filter: { waiting: true }, sort: [{ property: 'followUpAt', isAscending: true }], collapseThreads: true };
  expect((await jmap('Email/query', { filter: query.filter }, core)).type).toBe('unsupportedFilter');
  expect((await jmap('Email/query', query)).ids).toEqual([emailId(two), emailId(one)]);
  expect(await web('waiting')).toMatchObject([{ subject: 'Two', followUpAt: earlier }, { subject: 'One', followUpAt: later }]);
  run('UPDATE threads SET follow_up_at = ? WHERE id = ?', [now() - 1, one.thread_id]);
  expect(dueFollowUps()).toBe(1);
  expect((await web('waiting'))[0]).toMatchObject({ subject: 'One', nudge: { sentAt: one.date } });
  expect((await jmap('Email/query', query)).ids).toEqual([emailId(one), emailId(two)]);
  await receive('Re: Two', 100, two.message_id);
  expect((await jmap('Email/query', query)).ids).toEqual([emailId(one)]);
  await act(one.thread_id, 'cancelFollowUp');
  expect(await web('waiting')).toEqual([]);
});

it('refuses reminders that would be due before a scheduled message goes out', async () => {
  const r = await h.call('POST', '/api/compose/send', { to: 'grace@ext.example', subject: 'Later', sendAt: now() + 3 * day, followUpAt: now() + day });
  expect(r.status).toBe(400);
  expect(get("SELECT id FROM outbox WHERE subject = 'Later'")).toBeFalsy();
});
