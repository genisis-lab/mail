/**
 * PGP keys over JMAP (CAP.wren; docs/jmap.md). The app does all the cryptography; the server only
 * checks and keeps what it is given, by the web's own code (services/pgp.ts):
 * PgpKey/get|set (other people's public keys), PgpBackup/set, PgpPublished/get|set.
 * PgpKey/lookup and PgpBackup/get are in wren.ts.
 */
import { all, get } from '../db/index.js';
import { sha256 } from '../lib/crypto.js';
import { HttpError } from '../lib/http.js';
import { deleteKey, keyLimitMessage, keySchema, pgpKeyDto, publishKey, removeBackup, saveBackup, saveKey, unpublishKey } from '../services/pgp.js';
import { MethodError, SetError, asSetError } from './errors.js';
import { CAP, checkSetSize, getIds, getProperties, isObject, method, pick } from './request.js';

const utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const personalOnly = (ctx: { user: { id: number }; actor: { id: number } }) => {
  if (ctx.user.id !== ctx.actor.id) throw new MethodError('accountNotSupportedByMethod', 'Keys belong to a person, not a shared mailbox');
};
const KEY_PROPS = ['fingerprint', 'name', 'emails', 'armored', 'createdAt'];
const keyObject = (r: any) => {
  const k = pgpKeyDto(r);
  return { id: String(k.id), fingerprint: k.fingerprint, name: k.name, emails: k.emails, armored: k.armored, createdAt: utc(k.createdAt) };
};
const savedRows = (userId: number) => all<any>('SELECT * FROM pgp_keys WHERE user_id = ? AND own = 0 ORDER BY name COLLATE NOCASE, id', [userId]);
const savedState = (userId: number) => sha256(JSON.stringify(savedRows(userId).map(keyObject))).slice(0, 16);
const publishedRow = (userId: number) => get<any>('SELECT * FROM pgp_keys WHERE user_id = ? AND own = 1', [userId]);

/** The message the web gives, as the description of a refusal. */
function failure(err: unknown): never {
  if (err instanceof HttpError && err.message === keyLimitMessage) throw new SetError('overQuota', err.message);
  throw err;
}

method('PgpKey/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const wanted = getIds(args, ctx, true);
  const props = getProperties(args, KEY_PROPS);
  const rows = savedRows(ctx.user.id).map(keyObject);
  const list = wanted ? rows.filter((r) => wanted.includes(r.id)) : rows;
  return { accountId: ctx.accountId, state: savedState(ctx.user.id), list: list.map((r) => pick(r, props)), notFound: wanted ? wanted.filter((id) => !rows.some((r) => r.id === id)) : [] };
});

method('PgpKey/set', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  checkSetSize(args);
  const userId = ctx.user.id;
  const oldState = savedState(userId);
  if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) throw new MethodError('stateMismatch', 'The saved keys changed');
  const created: Record<string, unknown> = {};
  const destroyed: string[] = [];
  const notCreated: Record<string, SetError> = {};
  const notUpdated: Record<string, SetError> = {};
  const notDestroyed: Record<string, SetError> = {};
  for (const [cid, patch] of Object.entries<unknown>(isObject(args.create) ? args.create : {})) {
    try {
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      for (const k of Object.keys(patch)) if (k !== 'armored') throw new SetError('invalidProperties', `Can’t set ${k}`, { properties: [k] });
      const r = keySchema.safeParse(patch);
      if (!r.success) throw new SetError('invalidProperties', `armored: ${r.error.issues[0].message}`, { properties: ['armored'] });
      let saved;
      try {
        saved = saveKey(userId, r.data.armored);
      } catch (err) {
        failure(err);
      }
      created[cid] = { ...keyObject(get('SELECT * FROM pgp_keys WHERE id = ?', [saved.key.id])), updated: saved.updated };
      ctx.createdIds.set(cid, String(saved.key.id));
    } catch (err) {
      notCreated[cid] = asSetError(err);
    }
  }
  for (const id of Object.keys(isObject(args.update) ? args.update : {})) notUpdated[id] = new SetError('invalidProperties', 'A saved key can’t be changed; save the newer key again');
  for (const id of Array.isArray(args.destroy) ? (args.destroy as unknown[]) : []) {
    const key = String(id);
    if (/^\d{1,15}$/.test(key) && deleteKey(userId, Number(key))) destroyed.push(key);
    else notDestroyed[key] = new SetError('notFound', 'Not found');
  }
  return { accountId: ctx.accountId, oldState, newState: savedState(userId), created, updated: {}, destroyed, notCreated, notUpdated, notDestroyed };
});

/** `armored` for PgpBackup/set and PgpPublished/set: the key as text, or null to remove. */
function armoredArg(args: Record<string, any>): string | null {
  if (args.armored === null) return null;
  const r = keySchema.safeParse({ armored: args.armored });
  if (!r.success) throw new MethodError('invalidArguments', 'armored is a key as text, or null to remove it');
  return r.data.armored;
}

/** Keep (or with null, remove) the private key backup the app encrypted with the person's passphrase. */
method('PgpBackup/set', CAP.wren, async (args, ctx) => {
  personalOnly(ctx);
  const armored = armoredArg(args);
  try {
    if (armored === null) removeBackup(ctx.user.id);
    else await saveBackup(ctx.user, armored);
  } catch (err) {
    if (err instanceof HttpError) throw new MethodError(err.status === 409 ? 'forbidden' : 'invalidArguments', err.message);
    throw err;
  }
  const b = get<{ fingerprint: string; updated_at: number }>('SELECT fingerprint, updated_at FROM pgp_backups WHERE user_id = ?', [ctx.user.id]);
  return { accountId: ctx.accountId, backup: b ? { fingerprint: b.fingerprint, updatedAt: utc(b.updated_at) } : null };
});

method('PgpPublished/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const wanted = getIds(args, ctx, true);
  const props = getProperties(args, KEY_PROPS);
  const row = publishedRow(ctx.user.id);
  const obj = row ? { ...keyObject(row), id: 'singleton' } : null;
  return {
    accountId: ctx.accountId,
    state: sha256(JSON.stringify(obj)).slice(0, 16),
    list: obj && (!wanted || wanted.includes('singleton')) ? [pick(obj, props)] : [],
    notFound: wanted ? wanted.filter((id) => id !== 'singleton' || !obj) : [],
  };
});

/** Publish (or with null, withdraw) the person's own public key for everyone on this server. */
method('PgpPublished/set', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const armored = armoredArg(args);
  try {
    if (armored === null) unpublishKey(ctx.user.id);
    else publishKey(ctx.user, armored);
  } catch (err) {
    if (err instanceof HttpError) throw new MethodError('invalidArguments', err.message);
    throw err;
  }
  const row = publishedRow(ctx.user.id);
  return { accountId: ctx.accountId, published: row ? { ...keyObject(row), id: 'singleton' } : null };
});
