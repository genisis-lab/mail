import { afterEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/server/db/index';
import { clearPaused, flushOutbox, queuedSends, queueSend, savePaused, stopLocal } from '../src/web/lib/outbox';
import { harness } from './harness';

it('lists the same queued and failed sends on web and Mac and removes a stopped submission', async () => {
  const h = harness();
  await h.setup();
  const password = 'a very long password';
  await h.login('admin@wren.test', password, 'admin');
  await h.call('POST', '/api/admin/users', { email: 'other@wren.test', name: 'Other', password });
  await h.call('PUT', '/api/admin/settings', { 'jmap.enabled': true });
  const key = (await h.call('POST', '/api/account/api-keys', { name: 'Mac', scope: 'mail' })).body.key;
  const headers = { Authorization: `Bearer ${key}` };
  const session = await h.app.request('/jmap/session', { headers });
  const accountId = (await session.json() as any).primaryAccounts['urn:ietf:params:jmap:mail'];
  const using = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission', 'https://github.com/genisis-lab/mail/jmap'];
  const jmap = async (method: string, args = {}) => {
    const result = await h.call('POST', '/jmap/api', { using, methodCalls: [[method, { accountId, ...args }, 'call']] }, headers);
    const [name, data] = result.body.methodResponses[0];
    expect(name, JSON.stringify(data)).toBe(method);
    return data;
  };
  const web = async () => (await h.call('GET', '/api/compose/outbox')).body.items;
  const send = async (subject: string) => {
    const r = await h.call('POST', '/api/compose/send', { to: 'other@wren.test', subject, html: '<p>Unsent</p>', sendAt: Date.now() + 3600000 });
    expect(r.status).toBe(200);
    return r.body.id;
  };
  const first = await send('Report');
  const second = await send('Trip');
  run("UPDATE outbox SET status = 'failed', last_error = 'Provider offline' WHERE message_id = ?", [first]);
  run("UPDATE messages SET status = 'failed' WHERE id = ?", [first]);
  const rows = await web();
  expect(rows).toMatchObject([
    { id: second, subject: 'Trip', status: 'queued', canStop: true },
    { id: first, subject: 'Report', status: 'failed', canStop: false, error: 'Provider offline' },
  ]);
  expect((await h.call('POST', `/api/compose/messages/${second}/cancel?job=${rows[1].job}`)).status).toBe(400);
  expect((await h.call('POST', `/api/mail/messages/${first}/retry?job=${rows[0].job}`)).status).toBe(400);
  const { list, next } = await jmap('Outbox/get');
  expect(next).toBeNull();
  expect(list).toMatchObject([
    { id: 'S' + rows[0].job, subject: 'Trip', canStop: true },
    { id: 'S' + rows[1].job, subject: 'Report', status: 'failed', canStop: false, error: 'Provider offline' },
  ]);
  expect((await jmap('Outbox/get', { before: list[0].id })).list).toEqual([list[1]]);
  expect((await h.call('GET', '/api/compose/outbox?before=' + rows[0].job)).body.items).toEqual([rows[1]]);
  await jmap('EmailSubmission/set', { update: { [list[0].id]: { undoStatus: 'canceled' } } });
  expect(await web()).toEqual([rows[1]]);
  expect((await jmap('Outbox/get')).list).toEqual([list[1]]);
  await h.login('other@wren.test', password, 'other');
  expect(await web()).toEqual([]);
});

describe('device outbox', () => {
  const item = { userId: 7, mailbox: null, subject: 'Holiday', payload: { subject: 'Holiday', html: 'Old' } };
  afterEach(() => vi.unstubAllGlobals());

  function storage() {
    const data = new Map<string, string>();
    const local = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    };
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('navigator', { onLine: true });
    return local;
  }

  it('signals storage failure so compose stays open, without overwriting old mail', () => {
    const local = storage();
    expect(queueSend(item)).toBe(true);
    const saved = queuedSends();
    vi.spyOn(local, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError'); });
    expect(queueSend(item)).toBe(false);
    expect(queuedSends()).toEqual(saved);
  });

  it('keeps malformed data intact and refuses new sends while it cannot be read', () => {
    const local = storage();
    local.setItem('wren:outbox', 'unreadable');
    expect(queueSend(item)).toBe(false);
    expect(local.getItem('wren:outbox')).toBe('unreadable');
  });

  it('does not replay a cancelled message or one paused for editing, even after restarting', async () => {
    storage();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(queueSend(item)).toBe(true);
    expect(queueSend(item)).toBe(true);
    const [a, b] = queuedSends();
    expect(await stopLocal(a.id, false)).toBe(true);
    expect(await stopLocal(b.id, true)).toBe(true);
    expect(savePaused(b.id, { ...item.payload, html: 'New' }, [])).toBe(true);
    await flushOutbox(7, vi.fn());
    expect(fetch).not.toHaveBeenCalled();
    expect(queuedSends()).toMatchObject([{ paused: true, payload: { html: 'New' } }]);
    clearPaused(b.id);
    expect(queuedSends()).toEqual([]);
  });

  it('preserves one send key on retry and prevents overlapping flushes', async () => {
    storage();
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError('Offline')).mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    expect(queueSend(item)).toBe(true);
    await flushOutbox(8, vi.fn());
    expect(fetch).not.toHaveBeenCalled();
    await flushOutbox(7, vi.fn());
    expect(queuedSends()).toHaveLength(1);
    await Promise.all([flushOutbox(7, vi.fn()), flushOutbox(7, vi.fn())]);
    expect(fetch).toHaveBeenCalledTimes(2);
    const ids = fetch.mock.calls.map(([, args]) => JSON.parse(args.body).clientSendId);
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).toEqual(ids[1]);
    expect(queuedSends()).toHaveLength(0);
  });
});
