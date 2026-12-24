import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get, run } from '../src/server/db/index';
import { runMaintenance } from '../src/server/jobs';
import { buildMime } from '../src/server/mail/compose';
import { ingest } from '../src/server/mail/ingest';
import { setSettings } from '../src/server/settings';
import { harness, processQueue } from './harness';

// Exercise both client APIs against the same mailbox. All recipients are local.
const owner = 'admin@wren.test';
const sender = 'bob@wren.test';
const password = 'a very long password';
const using = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission', 'https://github.com/genisis-lab/mail/jmap'];
const later = (hours: number) => Math.floor(Date.now() / 1000) * 1000 + hours * 3_600_000;
const utc = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
let h: ReturnType<typeof harness>;
let accountId: string;
let key: string;

beforeEach(async () => {
  h = harness();
  await h.setup();
  await h.login(owner, password, 'admin');
  await h.call('POST', '/api/admin/users', { email: sender, name: 'Bob', password });
  await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': true });
  await h.login(sender, password, 'sender');
  key = (await h.call('POST', '/api/account/api-keys', { name: 'Mac', scope: 'mail' })).body.key;
  const session = await h.app.request('/jmap/session', { headers: { Authorization: `Bearer ${key}` } });
  accountId = (await session.json() as any).primaryAccounts['urn:ietf:params:jmap:mail'];
});

async function jmap(method: string, args: Record<string, unknown>) {
  const { body } = await h.call('POST', '/jmap/api', {
    using, methodCalls: [[method, { accountId, ...args }, 'call']],
  }, { Authorization: `Bearer ${key}` });
  const [name, result] = body.methodResponses[0];
  expect(name, JSON.stringify(result)).toBe(method);
  return result;
}

async function email(subject: string) {
  const { ids } = await jmap('Email/query', { filter: { subject } });
  expect(ids).toHaveLength(1);
  const { list } = await jmap('Email/get', { ids, properties: ['threadId', 'subject', 'mailboxIds', 'preview', 'followUpAt', 'draftFollowUpAt'] });
  return list[0];
}

const webThreads = async (view: string) => (await h.call('GET', `/api/mail/threads?view=${view}`)).body.threads;
const adminJob = async (subject: string) => (await h.call('GET', `/api/admin/outbox?q=${encodeURIComponent(subject)}`)).body.items[0];

it('sends a web draft from JMAP and keeps the waiting list and reminder in sync both ways', async () => {
  const subject = 'Please review this plan';
  const followUpAt = later(48);
  const draft = await h.call('POST', '/api/compose/drafts', { to: owner, subject, html: '<p>First draft</p>', followUpAt });
  const original = await email(subject);
  expect(original).toMatchObject({ preview: 'First draft', mailboxIds: { drafts: true }, draftFollowUpAt: utc(followUpAt), followUpAt: null });
  const identity = (await jmap('Identity/get', { ids: null })).list.find((i: any) => i.email === sender);
  const sent = await jmap('EmailSubmission/set', { create: { s: { emailId: original.id, identityId: identity.id } } });
  expect(sent.created.s.undoStatus).toBe('final');
  expect(await webThreads('waiting')).toHaveLength(0);
  await processQueue();
  const current = await email(subject);
  expect(current).toMatchObject({ mailboxIds: { sent: true }, draftFollowUpAt: null, followUpAt: utc(followUpAt) });
  expect(await webThreads('waiting')).toMatchObject([{ id: draft.body.threadId, subject, followUpAt }]);
  const changed = later(72);
  await h.call('POST', '/api/mail/threads/actions', { threadIds: [draft.body.threadId], action: { type: 'followUp', at: changed } });
  expect((await email(subject)).followUpAt).toBe(utc(changed));
  await jmap('Thread/act', { threadIds: [current.threadId], action: { type: 'cancelFollowUp' } });
  expect(await webThreads('waiting')).toHaveLength(0);
  h.as('admin');
  expect(await webThreads('inbox')).toContainEqual(expect.objectContaining({ subject }));
});

it('edits a Mac draft in webmail, schedules it, then cancels from JMAP without losing the draft reminder', async () => {
  const subject = 'Project update';
  const at = later(30);
  const result = await jmap('Email/set', { create: { d: {
    mailboxIds: { drafts: true }, from: [{ email: sender }], to: [{ email: owner }], subject,
    textBody: [{ partId: '1', type: 'text/plain' }], bodyValues: { '1': { value: 'Original' } }, draftFollowUpAt: utc(at),
  } } });
  const [row] = await webThreads('drafts');
  const draft = (await h.call('GET', `/api/mail/threads/${row.id}`)).body.messages[0];
  expect(draft).toMatchObject({ subject, text: 'Original', draftFollowUpAt: at });
  await h.call('PUT', `/api/compose/drafts/${draft.id}`, { subject, to: owner, html: '<p>Edited</p>' });
  const current = await email(subject);
  expect(current.id).not.toBe(result.created.d.id);
  expect(current).toMatchObject({ preview: 'Edited', draftFollowUpAt: utc(at) });
  const sendAt = later(2);
  await h.call('POST', `/api/compose/drafts/${draft.id}/send`, { sendAt });
  const [submission] = (await jmap('EmailSubmission/get', { ids: null })).list;
  expect(submission).toMatchObject({ emailId: current.id, sendAt: utc(sendAt), undoStatus: 'pending' });
  const cancelled = await jmap('EmailSubmission/set', { update: { [submission.id]: { undoStatus: 'canceled' } } });
  expect(cancelled.updated).toEqual({ [submission.id]: null });
  expect((await h.call('GET', `/api/compose/drafts/${draft.id}`)).body).toMatchObject({ text: 'Edited', draftFollowUpAt: at });
  expect(await webThreads('waiting')).toHaveLength(0);
  expect(await webThreads('scheduled')).toHaveLength(0);
});

describe('cancelled delivery', () => {
  it('keeps a weekly send withdrawn when a browser replays it after a JMAP cancellation and draft deletion', async () => {
    const payload = {
      to: owner, subject: 'Weekly update', html: '<p>Do not send</p>', sendAt: later(2),
      recurrence: { frequency: 'weekly', timeZone: 'America/New_York' }, clientSendId: 'weekly-browser-attempt',
    };
    const send = () => h.call('POST', '/api/compose/send', payload);
    const { body } = await send();
    const [job] = (await jmap('Outbox/get', {})).list;
    expect(job).toMatchObject({ status: 'queued', recurrence: 'weekly', canStop: true });
    expect((await send()).body).toMatchObject({ id: body.id, alreadyQueued: true, status: 'queued' });
    const cancel = await jmap('EmailSubmission/set', { update: { [job.id]: { undoStatus: 'canceled' } } });
    expect(cancel.updated).toEqual({ [job.id]: null });
    expect((await h.call('GET', '/api/compose/outbox')).body.items).toEqual([]);
    expect(get('SELECT recurrence FROM messages WHERE id = ?', [body.id])).toEqual({ recurrence: null });
    expect((await send()).body).toMatchObject({ status: 'cancelled', alreadyQueued: true });
    expect((await h.call('DELETE', `/api/compose/drafts/${body.id}`)).status).toBe(200);
    expect(get('SELECT id FROM outbox WHERE message_id = ?', [body.id])).toBeUndefined();
    runMaintenance();
    expect((await send()).body).toMatchObject({ status: 'cancelled', alreadyQueued: true, id: null });
    expect((await jmap('Outbox/get', {})).list).toHaveLength(0);
    expect(await webThreads('drafts')).toHaveLength(0);
    expect(await webThreads('scheduled')).toHaveLength(0);
    run('UPDATE send_receipts SET removed_at = 0 WHERE outbox_id IS NULL');
    runMaintenance();
    expect(get('SELECT 1 FROM send_receipts')).toBeUndefined();
  });

  it('coalesces concurrent browser retries and keeps the same key independent for another sender', async () => {
    const payload = { to: owner, subject: 'Reconnect', html: '<p>Only once</p>', clientSendId: 'send-once-after-connection-loss' };
    const send = () => h.call('POST', '/api/compose/send', payload);
    const [first, second] = await Promise.all([send(), send()]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(second.body.id).toBe(first.body.id);
    expect((await send()).body).toMatchObject({ alreadyQueued: true, id: first.body.id });
    expect((await jmap('Outbox/get', {})).list).toHaveLength(1);
    expect(await webThreads('drafts')).toHaveLength(0);
    h.as('admin');
    const independent = await send();
    expect(independent.status).toBe(200);
    expect(independent.body.id).not.toBe(first.body.id);
  });

  it.each(['undo', 'web schedule', 'JMAP schedule'])('keeps a sender withdrawal final after %s, editing and rescheduling', async (method) => {
    const subject = 'Withdrawn original';
    const { body } = await h.call('POST', '/api/compose/send', {
      to: owner, subject, html: '<p>First version</p>', sendAt: method === 'undo' ? null : later(1),
    });
    if (method === 'undo') expect(body.undoUntil).toBeGreaterThan(Date.now());
    const [submission] = (await jmap('EmailSubmission/get', { ids: null })).list;
    if (method === 'JMAP schedule') {
      const result = await jmap('EmailSubmission/set', { update: { [submission.id]: { undoStatus: 'canceled' } } });
      expect(result.updated).toEqual({ [submission.id]: null });
    } else {
      expect((await h.call('POST', `/api/compose/messages/${body.id}/cancel`)).body).toEqual({ draftId: body.id });
    }
    expect((await jmap('EmailSubmission/get', { ids: [submission.id] })).list[0].undoStatus).toBe('canceled');
    const revision = { to: owner, subject: 'Revised', html: '<p>Replacement version</p>' };
    expect((await h.call('PUT', `/api/compose/drafts/${body.id}`, revision)).status).toBe(200);
    expect((await h.call('POST', `/api/mail/messages/${body.id}/retry`)).status).toBe(400);
    h.as('admin');
    const job = await adminJob(subject);
    expect(job).toMatchObject({ status: 'cancelled', cancelled_by: 'sender', canRetry: false });
    const retry = () => h.call('POST', `/api/admin/outbox/${job.id}/retry`);
    expect((await retry()).status).toBe(400);
    h.as('sender');
    expect((await h.call('GET', `/api/compose/drafts/${body.id}`)).body).toMatchObject({ status: 'draft', text: 'Replacement version' });
    const sendAt = later(3);
    await h.call('POST', `/api/compose/drafts/${body.id}/send`, { sendAt });
    h.as('admin');
    expect((await retry()).status).toBe(400);
    await processQueue();
    expect(await webThreads('inbox')).not.toContainEqual(expect.objectContaining({ subject }));
    expect(await adminJob('Revised')).toMatchObject({ status: 'queued', next_attempt_at: sendAt });
  });

  it('allows only an administrator to retry an administrative cancellation', async () => {
    const subject = 'Paused by admin';
    const { body } = await h.call('POST', '/api/compose/send', { to: owner, subject, html: '<p>Ready</p>', sendAt: later(1) });
    h.as('admin');
    const job = await adminJob(subject);
    expect((await h.call('POST', `/api/admin/outbox/${job.id}/cancel`)).status).toBe(200);
    expect(await adminJob(subject)).toMatchObject({ cancelled_by: 'admin', canRetry: true });
    h.as('sender');
    expect((await h.call('POST', `/api/mail/messages/${body.id}/retry`)).status).toBe(400);
    h.as('admin');
    expect((await h.call('POST', `/api/admin/outbox/${job.id}/retry`)).status).toBe(200);
    await vi.waitFor(async () => expect(await adminJob(subject)).toMatchObject({ status: 'sent', cancelled_by: null, canRetry: false }));
    expect(await webThreads('inbox')).toContainEqual(expect.objectContaining({ subject }));
  });
});

it('keeps the web and JMAP delivery states aligned after a missing blob and retry exhaustion', async () => {
  setSettings({ 'mail.maxRetries': 2 });
  const subject = 'Storage failed';
  const { body } = await h.call('POST', '/api/compose/send', { to: owner, subject, html: '<p>Missing file</p>' });
  const attempt = async () => {
    run('UPDATE outbox SET raw_blob = ?, next_attempt_at = 0 WHERE message_id = ?', ['f'.repeat(64), body.id]);
    await processQueue();
  };
  await attempt();
  expect(await webThreads('sent')).toMatchObject([{ status: 'queued' }]);
  expect((await jmap('Outbox/get', {})).list).toMatchObject([{ status: 'queued', error: expect.stringMatching(/missing/) }]);
  await attempt();
  expect(await webThreads('sent')).toMatchObject([{ status: 'failed' }]);
  expect((await jmap('Outbox/get', {})).list).toMatchObject([{ status: 'failed', error: expect.stringMatching(/missing/) }]);
  const [submission] = (await jmap('EmailSubmission/get', { ids: null })).list;
  expect(submission.deliveryStatus[owner].delivered).toBe('no');
});

it('finishes other queued mail even if an unreadable recipient list prevents logging the failure', async () => {
  setSettings({ 'mail.maxRetries': 1 });
  const send = (subject: string) => h.call('POST', '/api/compose/send', { to: owner, subject, html: '<p>Message</p>' });
  const bad = (await send('Bad job')).body.id;
  const good = (await send('Good job')).body.id;
  run('UPDATE outbox SET recipients = ? WHERE message_id = ?', ['unreadable', bad]);
  run('UPDATE outbox SET next_attempt_at = 0 WHERE message_id IN (?, ?)', [bad, good]);
  await processQueue();
  expect(get('SELECT status FROM messages WHERE id = ?', [bad])).toEqual({ status: 'failed' });
  expect(get('SELECT status FROM messages WHERE id = ?', [good])).toEqual({ status: 'sent' });
});

it('keeps sender withdrawals final in delivery logs after an unsuccessful attempt', async () => {
  const { body } = await h.call('POST', '/api/compose/send', { to: owner, subject: 'Withdrawn on retry', html: '<p>Try again</p>' });
  run('UPDATE outbox SET raw_blob = ?, next_attempt_at = 0 WHERE message_id = ?', ['f'.repeat(64), body.id]);
  await processQueue();
  expect((await h.call('POST', `/api/compose/messages/${body.id}/cancel`)).status).toBe(200);
  h.as('admin');
  const log = get<{ id: number }>('SELECT id FROM delivery_log WHERE message_id = ?', [body.id])!;
  const path = `/api/admin/delivery-log/${log.id}`;
  expect((await h.call('GET', path)).body.job.canRetry).toBe(false);
  expect((await h.call('POST', path + '/retry')).status).toBe(400);
});

it('edits a web calendar event through JMAP and sees its removal from the web', async () => {
  const start = Date.UTC(2026, 10, 16, 17);
  const end = start + 3_600_000;
  const created = await h.call('POST', '/api/calendar/events', { title: 'Planning', start, end });
  const id = String(created.body.id);
  const { list, state } = await jmap('CalendarEvent/get', { ids: [id] });
  expect(list).toMatchObject([{ id, start: utc(start), end: utc(end), canEdit: true }]);
  const updated = await jmap('CalendarEvent/set', { ifInState: state, update: { [id]: { location: 'Boardroom' } } });
  expect(updated.updated).toEqual({ [id]: null });
  const web = await h.call('GET', `/api/calendar?from=${start}&to=${end}`);
  expect(web.body.events).toMatchObject([{ title: 'Planning', location: 'Boardroom', start, end }]);
  expect((await h.call('DELETE', `/api/calendar/events/${id}`)).status).toBe(200);
  expect((await jmap('CalendarEvent/get', { ids: [id] })).notFound).toEqual([id]);
});

it('gets every cancelled invitation returned by query, including dateless cancellations in either order', async () => {
  async function deliver(uid: string, method: 'REQUEST' | 'CANCEL', dated = method === 'REQUEST') {
    const content = [
      'BEGIN:VCALENDAR', 'METHOD:' + method, 'BEGIN:VEVENT', 'UID:' + uid, 'SEQUENCE:' + (method === 'REQUEST' ? 0 : 1),
      ...(dated ? ['DTSTART:20261016T170000Z', 'DTEND:20261016T180000Z', 'SUMMARY:' + uid] : []),
      'ORGANIZER;CN=Maya:mailto:maya@northwind.example', 'ATTENDEE;CN=Bob:mailto:' + sender, 'END:VEVENT', 'END:VCALENDAR',
    ].join('\r\n');
    const { raw } = await buildMime({ from: { address: 'maya@northwind.example' }, to: [{ address: sender }],
      subject: method + ' ' + uid, text: method, calendar: { method, content } });
    await ingest(raw, { rcptTo: [sender], source: 'test' });
  }
  await deliver('OriginalFirst', 'REQUEST');
  await deliver('OriginalFirst', 'CANCEL');
  await deliver('CancelFirst', 'CANCEL');
  await deliver('CancelFirst', 'REQUEST');
  await deliver('ControlWithDates', 'REQUEST');
  await deliver('ControlWithDates', 'CANCEL', true);
  const after = '2026-10-01T00:00:00Z';
  const before = '2026-11-01T00:00:00Z';
  const { ids } = await jmap('CalendarEvent/query', { after, before });
  const web = (await h.call('GET', `/api/calendar?from=${Date.parse(after)}&to=${Date.parse(before)}`)).body.events;
  expect(web).toHaveLength(3);
  expect(web.every((ev: any) => ev.invite.cancelled)).toBe(true);
  expect(ids).toEqual(web.map((ev: any) => 'i' + ev.invite.messageId));
  const { list, notFound } = await jmap('CalendarEvent/get', { ids });
  expect(notFound).toEqual([]);
  expect(list).toMatchObject(web.map((ev: any) => ({
    title: ev.title, id: 'i' + ev.invite.messageId, start: utc(ev.start), end: utc(ev.end), invite: { cancelled: true, canReply: false },
  })));
});
