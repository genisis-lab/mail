/** PGP key lookups, for the web app (/api/me/pgp/lookup) and mail apps (JMAP PgpKey/lookup). */
import { z } from 'zod';
import { all, get, insert, now, run, tx } from '../db/index.js';
import { badRequest, conflict } from '../lib/http.js';
import { readPublicKey } from '../lib/pgp.js';
import { audit } from './audit.js';
import { userAddresses } from './users.js';

/**
 * The public keys known for some addresses, only for addresses that have one: the keys this
 * person saved, and the key published by whoever owns that address on this server.
 */
export function lookupKeys(userId: number, addresses: string[]): Record<string, { fingerprint: string; armored: string }[]> {
  const keys: Record<string, { fingerprint: string; armored: string }[]> = {};
  for (const address of new Set(addresses)) {
    const rows = all<{ fingerprint: string; armored: string }>(
      `SELECT fingerprint, armored FROM pgp_keys
        WHERE (user_id = ? AND own = 0 AND EXISTS (SELECT 1 FROM json_each(pgp_keys.emails) WHERE value = ?))
           OR (own = 1 AND user_id IN (SELECT user_id FROM addresses WHERE address = ? AND kind IN ('mailbox', 'alias') AND enabled = 1))
        ORDER BY own DESC, id`,
      [userId, address, address],
    );
    const unique = rows.filter((r, i) => rows.findIndex((o) => o.fingerprint === r.fingerprint) === i);
    if (unique.length) keys[address] = unique;
  }
  return keys;
}

// ── The keys a person keeps (web: /api/me/pgp; JMAP: PgpKey, PgpBackup, PgpPublished) ──
// The browser or app does the cryptography; the server only checks what it is given and stores it.

export const MAX_SAVED_KEYS = 500;
export const keyLimitMessage = `You can keep up to ${MAX_SAVED_KEYS} keys`;
export const keySchema = z.object({ armored: z.string().min(1).max(100_000) });
export const pgpKeyDto = (r: any) => ({ id: r.id, fingerprint: r.fingerprint, name: r.name, emails: JSON.parse(r.emails) as string[], armored: r.armored, createdAt: r.created_at });

type Person = { id: number; email: string };

/** Keep an encrypted private key backup (one key per person). */
export async function saveBackup(user: Person, armored: string, ip?: string) {
  const { readPrivateKeys } = await import('openpgp');
  const keys = await readPrivateKeys({ armoredKeys: armored }).catch(() => { throw badRequest('Invalid PGP private key'); });
  if (keys.length !== 1 || keys[0].isDecrypted()) throw badRequest('Back up exactly one passphrase-protected private key. Unencrypted private keys are not accepted.');
  const key = readPublicKey(keys[0].toPublic().armor());
  if (!key.emails.some((e) => userAddresses(user.id).includes(e) || e === user.email.toLowerCase())) throw badRequest(`This key isn’t for ${user.email}`, 'pgp_not_yours');
  const existing = get<{ fingerprint: string }>('SELECT fingerprint FROM pgp_backups WHERE user_id = ?', [user.id]);
  if (existing && existing.fingerprint !== key.fingerprint) throw conflict('A different key is backed up. Download it before removing its backup and saving another key.');
  run(`INSERT INTO pgp_backups (user_id, fingerprint, armored, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET armored = excluded.armored, updated_at = excluded.updated_at`, [user.id, key.fingerprint, keys[0].armor(), now()]);
  audit(user.id, 'account.pgp_backup_saved', key.fingerprint, undefined, ip);
}

export function removeBackup(userId: number, ip?: string) {
  run('DELETE FROM pgp_backups WHERE user_id = ?', [userId]);
  audit(userId, 'account.pgp_backup_removed', undefined, undefined, ip);
}

/** Publish the person's own public key to everyone on this server, replacing the one before. */
export function publishKey(user: Person, armored: string, ip?: string) {
  const key = readPublicKey(armored);
  const mine = new Set([user.email.toLowerCase(), ...userAddresses(user.id)]);
  if (!key.emails.some((e) => mine.has(e))) throw badRequest(`This key isn’t for ${user.email}`, 'pgp_not_yours');
  const id = tx(() => {
    run('DELETE FROM pgp_keys WHERE user_id = ? AND own = 1', [user.id]);
    return insert('INSERT INTO pgp_keys (user_id, own, fingerprint, name, emails, armored, created_at) VALUES (?, 1, ?, ?, ?, ?, ?)', [user.id, key.fingerprint, key.name, JSON.stringify(key.emails), key.armored, now()]);
  });
  audit(user.id, 'account.pgp_published', key.fingerprint, undefined, ip);
  return pgpKeyDto(get('SELECT * FROM pgp_keys WHERE id = ?', [id]));
}

export function unpublishKey(userId: number, ip?: string) {
  if (run('DELETE FROM pgp_keys WHERE user_id = ? AND own = 1', [userId]).changes) audit(userId, 'account.pgp_unpublished', undefined, undefined, ip);
}

/** Save someone's public key; saving one again replaces it. */
export function saveKey(userId: number, armored: string) {
  const key = readPublicKey(armored);
  const exists = get('SELECT 1 FROM pgp_keys WHERE user_id = ? AND own = 0 AND fingerprint = ?', [userId, key.fingerprint]);
  if (!exists && (get<{ c: number }>('SELECT COUNT(*) AS c FROM pgp_keys WHERE user_id = ? AND own = 0', [userId])?.c ?? 0) >= MAX_SAVED_KEYS) throw badRequest(keyLimitMessage);
  run(
    `INSERT INTO pgp_keys (user_id, own, fingerprint, name, emails, armored, created_at) VALUES (?, 0, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, own, fingerprint) DO UPDATE SET name = excluded.name, emails = excluded.emails, armored = excluded.armored`,
    [userId, key.fingerprint, key.name, JSON.stringify(key.emails), key.armored, now()],
  );
  return { key: pgpKeyDto(get('SELECT * FROM pgp_keys WHERE user_id = ? AND own = 0 AND fingerprint = ?', [userId, key.fingerprint])), updated: !!exists };
}

export const deleteKey = (userId: number, id: number) => run('DELETE FROM pgp_keys WHERE id = ? AND user_id = ? AND own = 0', [id, userId]).changes > 0;
