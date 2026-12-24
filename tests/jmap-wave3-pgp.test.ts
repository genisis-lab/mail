import { generateKey } from 'openpgp';
import { beforeAll, describe, expect, it } from 'vitest';
import { all, get, run } from '../src/server/db/index';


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

const pair = (email: string, passphrase?: string) => generateKey({ userIDs: [{ name: 'Test', email }], passphrase, format: 'armored' });

describe('PGP over JMAP', () => {
  it('saves, lists and removes other people’s public keys', async () => {
    const kim = await pair('kim@example.com');
    const [, c] = await call('PgpKey/set', { create: { k: { armored: kim.publicKey } } });
    const k = c.created.k;
    expect(k).toMatchObject({ emails: ['kim@example.com'], updated: false });
    expect(k.fingerprint).toMatch(/^[0-9A-F]{40,}$/i);
    const web = await h.call('GET', '/api/me/pgp');
    expect(web.body.keys.map((x: any) => x.fingerprint)).toEqual([k.fingerprint]);
    // Saving it again replaces it.
    expect((await call('PgpKey/set', { create: { k: { armored: kim.publicKey } } }))[1].created.k).toMatchObject({ id: k.id, updated: true });
    const [, g] = await call('PgpKey/get', { ids: null, properties: ['fingerprint', 'emails'] });
    expect(g.list).toEqual([{ id: k.id, fingerprint: k.fingerprint, emails: ['kim@example.com'] }]);
    expect((await call('PgpKey/lookup', { addresses: ['kim@example.com'] }))[1].keys['kim@example.com'][0].fingerprint).toBe(k.fingerprint);
    const [, d] = await call('PgpKey/set', { destroy: [k.id, '99999'], update: { [k.id]: { name: 'x' } } });
    expect(d.destroyed).toEqual([k.id]);
    expect(d.notDestroyed['99999'].type).toBe('notFound');
    expect(d.notUpdated[k.id].type).toBe('invalidProperties');
  });

  it('refuses private keys and things that aren’t keys, and stops at the limit', async () => {
    const mine = await pair('admin@wren.test', 'pass phrase');
    const [, c] = await call('PgpKey/set', { create: { priv: { armored: mine.privateKey }, junk: { armored: 'hello' }, none: {} } });
    expect(c.notCreated.priv).toMatchObject({ type: 'invalidProperties' });
    expect(c.notCreated.priv.description).toMatch(/private key/);
    expect(c.notCreated.junk.description).toMatch(/isn’t a PGP public key/);
    expect(c.notCreated.none.type).toBe('invalidProperties');
    for (let i = 0; i < 500; i++) run(`INSERT INTO pgp_keys (user_id, own, fingerprint, name, emails, armored, created_at) VALUES (?, 0, ?, 'x', '[]', 'x', 1)`, [userId, `FP${i}`]);
    const [, full] = await call('PgpKey/set', { create: { k: { armored: (await pair('lee@example.com')).publicKey } } });
    expect(full.notCreated.k).toMatchObject({ type: 'overQuota', description: 'You can keep up to 500 keys' });
    run('DELETE FROM pgp_keys');
  });

  it('keeps the encrypted backup and the published key', async () => {
    const mine = await pair('admin@wren.test', 'pass phrase');
    const [, b] = await call('PgpBackup/set', { armored: mine.privateKey });
    expect(b.backup.fingerprint).toMatch(/^[0-9A-F]+$/i);
    expect((await call('PgpBackup/get', { ids: null }))[1].list[0]).toMatchObject({ id: 'singleton', fingerprint: b.backup.fingerprint });
    expect((await h.call('GET', '/api/me/pgp/backup')).body.backup.fingerprint).toBe(b.backup.fingerprint);
    // An unprotected key, and someone else's, are refused.
    const open = await pair('admin@wren.test');
    expect((await call('PgpBackup/set', { armored: open.privateKey }))[1]).toMatchObject({ type: 'invalidArguments' });
    const other = await pair('other@example.com', 'x');
    expect((await call('PgpBackup/set', { armored: other.privateKey }))[1].description).toMatch(/isn’t for admin@wren.test/);
    expect((await call('PgpBackup/set', { armored: 5 }))[1].type).toBe('invalidArguments');

    expect((await call('PgpPublished/get', { ids: null }))[1].list).toEqual([]);
    const [, p] = await call('PgpPublished/set', { armored: mine.publicKey });
    expect(p.published).toMatchObject({ id: 'singleton', emails: ['admin@wren.test'] });
    expect((await h.call('GET', '/api/me/pgp')).body.published.fingerprint).toBe(p.published.fingerprint);
    expect((await call('PgpPublished/get', { ids: null }))[1].list[0]).toMatchObject({ id: 'singleton', fingerprint: p.published.fingerprint });
    expect((await call('PgpPublished/set', { armored: other.publicKey }))[1].description).toMatch(/isn’t for admin@wren.test/);
    expect((await call('PgpPublished/set', { armored: null }))[1].published).toBeNull();
    expect((await call('PgpBackup/set', { armored: null }))[1].backup).toBeNull();
    expect(all('SELECT 1 FROM pgp_backups')).toEqual([]);
    expect(all('SELECT 1 FROM audit_log WHERE action IN (?, ?)', ['account.pgp_published', 'account.pgp_backup_saved'])).toHaveLength(2);
  });

  it('needs Wren’s capability and the person’s own account', async () => {
    for (const m of ['PgpKey/get', 'PgpKey/set', 'PgpBackup/set', 'PgpPublished/get', 'PgpPublished/set']) {
      expect((await call(m, { armored: null, ids: null }, account, CORE))[1].type).toBe('unknownMethod');
      expect((await call(m, { armored: null, ids: null }, shared))[1].type).toBe('accountNotSupportedByMethod');
    }
  });
});
