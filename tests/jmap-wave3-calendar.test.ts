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

import { buildMime } from '../src/server/mail/compose';
import { ingest } from '../src/server/mail/ingest';

const DAY = 86_400_000;
const from = '2026-10-01T00:00:00Z';
const to = '2026-11-01T00:00:00Z';

describe('CalendarEvent', () => {
  let id: string;

  it('adds, reads, changes and removes an event, as the web does', async () => {
    const [name, c] = await call('CalendarEvent/set', { create: { a: { title: ' Lunch ', start: '2026-10-05T12:00:00Z', end: '2026-10-05T13:00:00Z', location: 'Cafe', notes: 'Bring notes' } } });
    expect(name).toBe('CalendarEvent/set');
    id = c.created.a.id;
    expect(c.created.a).toMatchObject({ title: 'Lunch', start: '2026-10-05T12:00:00Z', end: '2026-10-05T13:00:00Z', allDay: false, location: 'Cafe', canEdit: true, invite: null });
    expect(c.newState).not.toBe(c.oldState);
    // The web sees the same row.
    const web = await h.call('GET', `/api/calendar?from=${Date.parse(from)}&to=${Date.parse(to)}`);
    expect(web.body.events.map((e: any) => e.title)).toEqual(['Lunch']);

    const [, g] = await call('CalendarEvent/get', { ids: [id, '999'], properties: ['title', 'start'] });
    expect(g.list).toEqual([{ id, title: 'Lunch', start: '2026-10-05T12:00:00Z' }]);
    expect(g.notFound).toEqual(['999']);

    const [, u] = await call('CalendarEvent/set', { update: { [id]: { location: 'Office', 'end': '2026-10-05T14:00:00Z' } } });
    expect(u.updated).toEqual({ [id]: null });
    expect(get<any>('SELECT location, end_at FROM calendar_events WHERE id = ?', [Number(id)])).toEqual({ location: 'Office', end_at: Date.UTC(2026, 9, 5, 14) });

    const [, q] = await call('CalendarEvent/query', { after: from, before: to });
    expect(q.ids).toEqual([id]);
    const [, d] = await call('CalendarEvent/set', { destroy: [id, '12345'] });
    expect(d.destroyed).toEqual([id]);
    expect(d.notDestroyed['12345'].type).toBe('notFound');
  });

  it('uses the web’s checks and messages', async () => {
    const [, c] = await call('CalendarEvent/set', {
      create: {
        noTitle: { title: ' ', start: '2026-10-05T12:00:00Z', end: '2026-10-05T13:00:00Z' },
        backwards: { title: 'x', start: '2026-10-05T12:00:00Z', end: '2026-10-05T11:00:00Z' },
        allDay: { title: 'x', allDay: true, start: '2026-10-05T12:00:00Z', end: '2026-10-06T12:00:00Z' },
        badDate: { title: 'x', start: 'tomorrow', end: '2026-10-06T12:00:00Z' },
        extra: { title: 'x', start: '2026-10-05T12:00:00Z', end: '2026-10-05T13:00:00Z', canEdit: false },
      },
    });
    expect(c.notCreated.noTitle).toMatchObject({ type: 'invalidProperties', description: 'title: Add a title' });
    expect(c.notCreated.backwards.description).toBe('end: The event can’t end before it starts');
    expect(c.notCreated.allDay.description).toContain('midnight to midnight');
    expect(c.notCreated.badDate.type).toBe('invalidProperties');
    expect(c.notCreated.extra.type).toBe('invalidProperties');
    const [, t] = await call('CalendarEvent/query', { after: from, before: '2027-10-01T00:00:00Z' });
    expect(t).toMatchObject({ type: 'invalidArguments', description: 'Pick a range of up to 100 days' });
  });

  it('shows invitations from mail, and refuses to change them', async () => {
    const ics = ['BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:uid-w3@example', 'DTSTART:20261016T170000Z', 'DTEND:20261016T180000Z', 'ORGANIZER;CN=Maya:mailto:maya@northwind.example', 'ATTENDEE;CN=Admin:mailto:admin@wren.test', 'SUMMARY:Planning', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    const { raw: mime } = await buildMime({ from: { address: 'maya@northwind.example', name: 'Maya' }, to: [{ address: 'admin@wren.test' }], subject: 'Invitation: Planning', text: 'Join us', calendar: { method: 'REQUEST', content: ics } });
    await ingest(mime, { rcptTo: ['admin@wren.test'], source: 'test' });
    const [, q] = await call('CalendarEvent/query', { after: from, before: to });
    expect(q.ids).toHaveLength(1);
    expect(q.ids[0]).toMatch(/^i\d+$/);
    const [, g] = await call('CalendarEvent/get', { ids: q.ids });
    expect(g.list[0]).toMatchObject({ title: 'Planning', start: '2026-10-16T17:00:00Z', end: '2026-10-16T18:00:00Z', canEdit: false, recurring: false });
    expect(g.list[0].invite).toMatchObject({ answer: null, cancelled: false, canReply: true, organizer: { email: 'maya@northwind.example' } });
    expect(g.list[0].invite.emailId).toMatch(/^M\d+T\d+C\d+/);
    const [, s] = await call('CalendarEvent/set', { update: { [q.ids[0]]: { title: 'Mine now' } }, destroy: [q.ids[0]] });
    expect(s.notUpdated[q.ids[0]].type).toBe('forbidden');
    expect(s.notDestroyed[q.ids[0]].type).toBe('forbidden');
    void DAY;
  });

  it('needs Wren’s capability, and is for the person’s own account', async () => {
    expect((await call('CalendarEvent/query', { after: from, before: to }, account, CORE))[1].type).toBe('unknownMethod');
    expect((await call('CalendarEvent/get', { ids: null }, shared))[1].type).toBe('accountNotSupportedByMethod');
    expect(all('SELECT 1 FROM calendar_events')).toEqual([]);
  });

  it('is listed in the session’s features', async () => {
    const res = await h.app.request('/jmap/session', { headers: { Authorization: `Bearer ${key}` } });
    const s = (await res.json()) as any;
    expect(s.accounts[account].accountCapabilities[WREN].features).toEqual(expect.arrayContaining(['calendar', 'filters', 'blocked', 'pgpKeys']));
    expect(s.accounts[shared].accountCapabilities[WREN].features).not.toContain('calendar');
  });
});
