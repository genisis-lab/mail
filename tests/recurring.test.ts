import { beforeAll, describe, expect, it } from 'vitest';
import { all, get, now, run } from '../src/server/db/index';
import { nextWakeAt } from '../src/server/jobs';
import { emailId } from '../src/server/jmap/ids';
import { nextOccurrence } from '../src/server/mail/recurrence';
import { advanceRecurring, storeUpload } from '../src/server/mail/send';
import { harness, processQueue } from './harness';

describe('Repeating calendar times', () => {
  it('keeps local time across DST and skips missed weeks', () => {
    const rule = { frequency: 'weekly' as const, timeZone: 'America/New_York', anchor: Date.parse('2026-03-01T14:00:00Z') };
    expect(nextOccurrence(rule, rule.anchor)).toBe(Date.parse('2026-03-08T13:00:00Z'));
    expect(nextOccurrence(rule, Date.parse('2026-03-29T14:00:00Z'))).toBe(Date.parse('2026-04-05T13:00:00Z'));
    expect(nextOccurrence({ ...rule, frequency: 'daily', anchor: Date.parse('2026-03-07T07:30:00Z') }, Date.parse('2026-03-07T07:30:00Z')))
      .toBe(Date.parse('2026-03-08T07:30:00Z')); // 02:30 does not exist, so 03:30
  });

  it('clamps the last day of short months without losing the original day', () => {
    const rule = { frequency: 'monthly' as const, timeZone: 'UTC', anchor: Date.parse('2028-01-31T09:00:00Z') };
    const feb = nextOccurrence(rule, rule.anchor);
    expect(feb).toBe(Date.parse('2028-02-29T09:00:00Z'));
    expect(nextOccurrence(rule, feb)).toBe(Date.parse('2028-03-31T09:00:00Z'));
  });
});

const h = harness();
let userId: number;
let key: string;
const address = 'admin@wren.test';
const recurring = { frequency: 'weekly', timeZone: 'UTC' };
const later = () => Math.floor(now() / 1000) * 1000 + 3600_000;
const active = () => all("SELECT * FROM messages WHERE recurrence IS NOT NULL");

beforeAll(async () => {
  await h.setup();
  await h.login(address, 'a very long password');
  userId = get('SELECT id FROM users WHERE email = ?', [address]).id;
  await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': true });
  key = (await h.call('POST', '/api/account/api-keys', { name: 'Mac', scope: 'mail' })).body.key;
});

async function jmap(method: string, args: Record<string, unknown>) {
  const { body } = await h.call('POST', '/jmap/api', {
    using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission', 'https://github.com/genisis-lab/mail/jmap'],
    methodCalls: [[method, { accountId: 'u' + userId, ...args }, 'c']],
  }, { Authorization: 'Bearer ' + key });
  expect(body.methodResponses[0][0]).toBe(method);
  return body.methodResponses[0][1];
}

async function deliver(id: number) {
  run("UPDATE outbox SET next_attempt_at = 0 WHERE message_id = ?", [id]);
  await processQueue();
}

it('schedules on the web, queues one new copy on success and stops the entire series via JMAP', async () => {
  const sendAt = later();
  run("UPDATE domains SET footer_text = 'One footer' WHERE name = 'wren.test'");
  const file = await storeUpload(userId, { filename: 'weekly.txt', contentType: 'text/plain', content: Buffer.from('weekly report') });
  const res = await h.call('POST', '/api/compose/send', {
    to: address, subject: 'Weekly report', html: '<p>Report</p>', attachments: [file.id], sendAt, recurrence: recurring,
  });
  expect(res.status).toBe(200);
  const first = active()[0];
  expect(first.status).toBe('queued');
  await advanceRecurring();
  expect(active()).toHaveLength(1);
  await deliver(first.id);
  expect(active()[0].status).toBe('sent');
  expect(nextWakeAt()).toBeLessThan(now() + 2000);
  // Two alarms racing, then another after a restart.
  await Promise.all([advanceRecurring(), advanceRecurring()]);
  await advanceRecurring();
  expect(active()).toHaveLength(1);
  const next = active()[0];
  expect(next.status).toBe('queued');
  expect(next.message_id).not.toBe(first.message_id);
  expect(next.send_at).toBe(sendAt + 7 * 86_400_000);
  expect(next.html_body.match(/One footer/g)).toHaveLength(1);
  expect(get('SELECT blob FROM attachments WHERE message_id = ?', [next.id])).toEqual({ blob: get('SELECT blob FROM attachments WHERE id = ?', [file.id]).blob });
  expect(all("SELECT id FROM outbox WHERE subject = 'Weekly report'")).toHaveLength(2);
  const queued = await jmap('EmailSubmission/query', { filter: { undoStatus: 'pending' } });
  const submissions = await jmap('EmailSubmission/get', { ids: queued.ids, properties: ['recurrence', 'emailId'] });
  expect(submissions.list).toEqual([{ id: queued.ids[0], emailId: emailId(next), recurrence: 'weekly' }]);
  const stopped = await jmap('EmailSubmission/set', { update: { [queued.ids[0]]: { undoStatus: 'canceled' } } });
  expect(stopped.updated).toEqual({ [queued.ids[0]]: null });
  expect(active()).toHaveLength(0);
  const draft = (await h.call('GET', '/api/compose/drafts/' + next.id)).body;
  expect(draft.html).toBe('<p>Report</p>');
  expect(draft.recurrence).toBeNull();
  run("UPDATE domains SET footer_text = NULL WHERE name = 'wren.test'");
});

it('creates a monthly series via JMAP and stops it from webmail', async () => {
  const d = (await h.call('POST', '/api/compose/drafts', { to: address, subject: 'Monthly' })).body;
  const id = emailId(get('SELECT * FROM messages WHERE id = ?', [d.id])!);
  const identity = (await jmap('Identity/get', {})).list[0];
  const c = { identityId: identity.id, emailId: id, recurrence: { ...recurring, frequency: 'monthly' },
    envelope: { mailFrom: { email: address, parameters: { HOLDUNTIL: new Date(later()).toISOString() } } } };
  expect((await jmap('EmailSubmission/set', { create: { m: c } })).created.m.undoStatus).toBe('pending');
  expect((await h.call('GET', '/api/compose/outbox')).body.items[0]).toMatchObject({ id: d.id, recurrence: 'monthly' });
  expect((await h.call('POST', '/api/compose/messages/' + d.id + '/cancel')).status).toBe(200);
  await advanceRecurring();
  expect(active()).toHaveLength(0);
});

it('does not repeat unsupported or unscheduled messages', async () => {
  for (const change of [
    { sendAt: null }, { recurrence: { ...recurring, frequency: 'hourly' } }, { recurrence: { ...recurring, timeZone: 'Moon/Base' } },
    { privateDays: 7 }, { pgpSign: true }, { followUpAt: later() + 3600_000 },
  ]) {
    const res = await h.call('POST', '/api/compose/send', { to: address, subject: 'Invalid repeat', sendAt: later(), recurrence: recurring, ...change });
    expect(res.status).toBe(400);
  }
  expect(active()).toHaveLength(0);
});

it('stops after a failed delivery and refuses a disabled sending identity', async () => {
  const res = await h.call('POST', '/api/compose/send', { to: address, subject: 'Disabled sender', sendAt: later(), recurrence: recurring });
  run('UPDATE addresses SET can_send = 0 WHERE address = ?', [address]);
  try {
    await deliver(res.body.id);
    await advanceRecurring();
    expect(get('SELECT status, recurrence FROM messages WHERE id = ?', [res.body.id])).toEqual({ status: 'failed', recurrence: null });
    expect(get("SELECT 1 FROM messages WHERE subject = 'Disabled sender' AND direction = 'in'")).toBeUndefined();
  } finally {
    run('UPDATE addresses SET can_send = 1 WHERE address = ?', [address]);
  }
});

it('notifies the sender if a limit prevents scheduling the next copy', async () => {
  const res = await h.call('POST', '/api/compose/send', { to: address, subject: 'Limit test', sendAt: later(), recurrence: recurring });
  await deliver(res.body.id);
  run('UPDATE users SET send_limit_per_day = 1 WHERE id = ?', [userId]);
  try {
    await advanceRecurring();
    expect(active()).toHaveLength(0);
    expect(get("SELECT text_body FROM messages WHERE subject = 'Repeating send stopped'").text_body).toContain('Daily sending limit');
  } finally {
    run('UPDATE users SET send_limit_per_day = NULL WHERE id = ?', [userId]);
  }
});

it('stops a repeating send when the user trashes the scheduled conversation', async () => {
  const res = await h.call('POST', '/api/compose/send', { to: address, subject: 'Trash', sendAt: later(), recurrence: recurring });
  run("UPDATE messages SET folder = 'trash' WHERE id = ?", [res.body.id]);
  expect(get('SELECT status, recurrence FROM messages WHERE id = ?', [res.body.id])).toEqual({ status: 'cancelled', recurrence: null });
  expect(get('SELECT status, cancelled_by FROM outbox WHERE message_id = ?', [res.body.id])).toEqual({ status: 'cancelled', cancelled_by: 'sender' });
});
