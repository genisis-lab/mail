/** The person's own aliases and sign-up (throwaway) addresses, for the web's /api/me/aliases and JMAP's Alias. */
import { z } from 'zod';
import { all, get, insert, now, run } from '../db/index.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/http.js';
import { domainOf, normalizeEmail } from '../lib/addr.js';
import { getSettings } from '../settings.js';
import { audit } from './audit.js';

const RESERVED = /^(postmaster|abuse|admin|administrator|root|hostmaster|webmaster|mailer-daemon|noreply|no-reply|security|support|billing|info|hello|sales|team)$/i;

export function aliasPolicy(userId: number) {
  const s = getSettings();
  const user = get<{ email: string; role: string }>('SELECT email, role FROM users WHERE id = ?', [userId])!;
  const domain = domainOf(user.email);
  const count = (throwaway: number) =>
    get<{ c: number }>(`SELECT COUNT(*) AS c FROM addresses WHERE user_id = ? AND kind = 'alias' AND created_by = ? AND throwaway = ?`, [userId, userId, throwaway])?.c ?? 0;
  const admin = user.role === 'owner' || user.role === 'admin';
  return {
    enabled: s['aliases.selfService'],
    limit: s['aliases.maxPerUser'],
    used: count(0),
    domain,
    throwaway: { enabled: admin || s['aliases.throwaway'], limit: admin ? 500 : s['aliases.maxThrowaway'], used: count(1) },
  };
}

/** The mailbox address and the aliases, each with how much mail it has received (for spotting a leaked sign-up address). */
export function listAliases(userId: number) {
  const aliases = all<any>(
    `SELECT id, address, name, kind, enabled, throwaway, description, created_by, created_at FROM addresses
      WHERE user_id = ? AND kind IN ('mailbox', 'alias') ORDER BY kind = 'alias', throwaway, address`,
    [userId],
  );
  const stats = new Map(
    all<{ a: string; n: number; last: number }>(
      `SELECT lower(delivered_to) AS a, COUNT(*) AS n, MAX(date) AS last FROM messages WHERE user_id = ? AND direction = 'in' AND delivered_to IS NOT NULL GROUP BY lower(delivered_to)`,
      [userId],
    ).map((r) => [r.a, r]),
  );
  return aliases.map((a) => ({
    id: a.id as number,
    address: a.address as string,
    name: a.name as string,
    kind: a.kind as string,
    own: a.created_by === userId,
    enabled: !!a.enabled,
    throwaway: !!a.throwaway,
    description: a.description as string,
    createdAt: a.created_at as number,
    received: stats.get(a.address.toLowerCase())?.n ?? 0,
    lastReceivedAt: stats.get(a.address.toLowerCase())?.last ?? null,
  }));
}

/** Four easy-to-read random characters. */
function shortCode() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  return [...crypto.getRandomValues(new Uint8Array(4))].map((b) => chars[b % chars.length]).join('');
}

function aliasDomain(domain: string) {
  const d = get<{ id: number }>('SELECT id FROM domains WHERE name = ? AND enabled = 1', [domain]);
  if (!d) throw badRequest('Your domain is not available');
  return d.id;
}

const taken = (address: string) => !!get('SELECT 1 FROM addresses WHERE address = ?', [address]) || !!get('SELECT 1 FROM users WHERE email = ?', [address]);

export const aliasSchema = z.object({ localPart: z.string().trim().min(1).max(64), name: z.string().trim().max(100).default('') });
export const throwawaySchema = z.object({ label: z.string().trim().max(40).default(''), description: z.string().trim().max(200).default('') });
export const aliasPatchSchema = z.object({ enabled: z.boolean().optional(), description: z.string().trim().max(200).optional() });

type Person = { id: number; name: string };

/** The checks before an ordinary alias is made. */
export function aliasCreatePolicy(userId: number) {
  const policy = aliasPolicy(userId);
  if (!policy.enabled) throw forbidden('Your administrator manages aliases');
  if (policy.used >= policy.limit) throw badRequest(`You can create up to ${policy.limit} aliases`, 'over_quota');
  return policy;
}

/** An ordinary alias, "local@your-domain". `input` is already checked with aliasSchema. */
export function makeAlias(user: Person, input: z.infer<typeof aliasSchema>, policy: ReturnType<typeof aliasPolicy>, ip?: string) {
  const local = input.localPart.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(local) || local.includes('..')) throw badRequest('Use letters, numbers, dots, dashes and underscores');
  if (RESERVED.test(local)) throw conflict('That address is reserved');
  const address = normalizeEmail(`${local}@${policy.domain}`);
  if (taken(address)) throw conflict('That address is already taken');
  const id = insert(`INSERT INTO addresses (address, domain_id, kind, user_id, name, can_send, created_by, created_at) VALUES (?, ?, 'alias', ?, ?, 1, ?, ?)`, [
    address,
    aliasDomain(policy.domain),
    user.id,
    input.name || user.name,
    user.id,
    now(),
  ]);
  audit(user.id, 'account.alias_created', address, undefined, ip);
  return { id, address, name: input.name || user.name, own: true };
}

/** The checks before a sign-up address is made. */
export function throwawayPolicy(userId: number) {
  const policy = aliasPolicy(userId);
  if (!policy.throwaway.enabled) throw forbidden('Your administrator hasn’t turned on throwaway addresses');
  if (policy.throwaway.used >= policy.throwaway.limit) throw badRequest(`You can have up to ${policy.throwaway.limit} throwaway addresses. Delete some you no longer use.`, 'over_quota');
  return policy;
}

/**
 * A throwaway address for signing up somewhere: "shop.k3x9@domain". If it
 * starts getting spam, turn it off; the sender gets a bounce and nothing else
 * changes.
 */
export function makeThrowaway(user: Person, input: z.infer<typeof throwawaySchema>, policy: ReturnType<typeof aliasPolicy>, ip?: string) {
  const label =
    input.label
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'signup';
  const domainId = aliasDomain(policy.domain);
  let address = '';
  for (let i = 0; i < 10 && !address; i++) {
    const candidate = normalizeEmail(`${label}.${shortCode()}@${policy.domain}`);
    if (!taken(candidate)) address = candidate;
  }
  if (!address) throw conflict('Couldn’t find a free address; try another label');
  const id = insert(
    `INSERT INTO addresses (address, domain_id, kind, user_id, name, can_send, description, throwaway, created_by, created_at) VALUES (?, ?, 'alias', ?, ?, 1, ?, 1, ?, ?)`,
    [address, domainId, user.id, user.name, input.description || input.label, user.id, now()],
  );
  audit(user.id, 'account.alias_created', address, { throwaway: true }, ip);
  return { id, address, name: user.name, own: true, throwaway: true, enabled: true };
}

/** Turn one of your aliases off (mail to it bounces) or on, or change its note. */
export function updateAlias(userId: number, id: number, input: z.infer<typeof aliasPatchSchema>, ip?: string) {
  const a = get<{ address: string }>(`SELECT address FROM addresses WHERE id = ? AND user_id = ? AND kind = 'alias'`, [id, userId]);
  if (!a) throw notFound('Alias not found');
  if (input.enabled !== undefined) run('UPDATE addresses SET enabled = ? WHERE id = ?', [input.enabled ? 1 : 0, id]);
  if (input.description !== undefined) run('UPDATE addresses SET description = ? WHERE id = ?', [input.description, id]);
  if (input.enabled !== undefined) audit(userId, input.enabled ? 'account.alias_enabled' : 'account.alias_disabled', a.address, undefined, ip);
}

export function deleteAlias(userId: number, id: number, ip?: string) {
  const a = get<{ address: string }>(`SELECT address FROM addresses WHERE id = ? AND user_id = ? AND kind = 'alias' AND created_by = ?`, [id, userId, userId]);
  if (!a) throw notFound('You can only remove aliases you created');
  run('DELETE FROM addresses WHERE id = ?', [id]);
  audit(userId, 'account.alias_deleted', a.address, undefined, ip);
}
