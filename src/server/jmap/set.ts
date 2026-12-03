/** The shape every Wren /set method shares: ifInState, create, update, destroy and the per-record errors (RFC 8620 5.3). */
import { HttpError } from '../lib/http.js';
import { asSetError, MethodError, SetError } from './errors.js';
import { checkSetSize, isObject, type JmapContext } from './request.js';

/** A route's refusal as a SetError; a count limit (code over_quota) is `overQuota`. */
export function setError(err: unknown): SetError {
  if (err instanceof HttpError && err.code === 'over_quota') return new SetError('overQuota', err.message);
  return asSetError(err);
}

export const utcDate = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export interface SetHandlers {
  state: () => string;
  /** Make one; returns its id and the object to answer with. */
  create?: (patch: Record<string, any>, ctx: JmapContext) => { id: string; object: unknown };
  update?: (id: string, patch: Record<string, any>) => void;
  destroy?: (id: string) => void;
}

export function runSet(args: Record<string, any>, ctx: JmapContext, h: SetHandlers) {
  checkSetSize(args);
  const oldState = h.state();
  if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) throw new MethodError('stateMismatch', 'This changed since you last read it');
  const created: Record<string, unknown> = {};
  const updated: Record<string, null> = {};
  const destroyed: string[] = [];
  const notCreated: Record<string, SetError> = {};
  const notUpdated: Record<string, SetError> = {};
  const notDestroyed: Record<string, SetError> = {};
  const refuse = (what: string) => new SetError('forbidden', `${what} can’t be done from an app`);
  for (const [cid, patch] of Object.entries<unknown>(isObject(args.create) ? args.create : {})) {
    try {
      if (!h.create) throw refuse('Creating these');
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      const made = h.create(patch, ctx);
      created[cid] = made.object;
      ctx.createdIds.set(cid, made.id);
    } catch (err) {
      notCreated[cid] = setError(err);
    }
  }
  for (const [id, patch] of Object.entries<unknown>(isObject(args.update) ? args.update : {})) {
    try {
      if (!h.update) throw refuse('Changing these');
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      h.update(id, patch);
      updated[id] = null;
    } catch (err) {
      notUpdated[id] = setError(err);
    }
  }
  for (const id of Array.isArray(args.destroy) ? (args.destroy as unknown[]) : []) {
    const key = String(id);
    try {
      if (!h.destroy) throw refuse('Removing these');
      h.destroy(key);
      destroyed.push(key);
    } catch (err) {
      notDestroyed[key] = setError(err);
    }
  }
  return { accountId: ctx.accountId, oldState, newState: h.state(), created, updated, destroyed, notCreated, notUpdated, notDestroyed };
}

/** A numeric row id from its string form, or a "no such" error. */
export function rowId(id: string, what: string): number {
  if (!/^\d{1,15}$/.test(id)) throw new SetError('notFound', `No such ${what}`);
  return Number(id);
}
