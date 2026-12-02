/**
 * Filters and blocked senders over JMAP (CAP.wren; docs/jmap.md): Filter/get|set, BlockedSender/get|set.
 * The rules and messages are the web's (services/filters.ts). A filter that forwards mail is shown
 * but never made or changed here: where mail is forwarded to is decided on the web.
 */
import { get } from '../db/index.js';
import { sha256 } from '../lib/crypto.js';
import { addBlocked, blockedSchema, createFilter, deleteFilter, filterSchema, listBlocked, listFilters, removeBlocked, updateFilter } from '../services/filters.js';
import { labelMailboxId, parseLabelId } from './ids.js';
import { MethodError, SetError, asSetError } from './errors.js';
import { CAP, applyPatch, checkSetSize, getIds, getProperties, isObject, method, pick } from './request.js';

const utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const personalOnly = (ctx: { user: { id: number }; actor: { id: number } }) => {
  if (ctx.user.id !== ctx.actor.id) throw new MethodError('accountNotSupportedByMethod', 'Filters and blocked senders belong to a person, not a shared mailbox');
};
const BAD_ID = /^\d{1,15}$/;
const FORWARDS = 'Filters that forward mail are changed on Wren on the web';

// ── Filters ─────────────────────────────────────────────────────────────────

type Listed = ReturnType<typeof listFilters>[number];

/** The filter as an app sees it: a label is its mailbox id, and one that forwards can't be edited here. */
function filterObject(f: Listed) {
  const actions: Record<string, unknown> = { ...f.actions };
  if (typeof f.actions.labelId === 'number') {
    const label = get<{ id: number; created_at: number }>('SELECT id, created_at FROM labels WHERE id = ?', [f.actions.labelId]);
    if (label) actions.labelId = labelMailboxId(label);
    else delete actions.labelId;
  }
  return { id: String(f.id), name: f.name, enabled: f.enabled, criteria: f.criteria, actions, canEdit: !f.actions.forwardTo };
}

const filterState = (userId: number) => sha256(JSON.stringify(listFilters(userId).map(filterObject))).slice(0, 16);

method('Filter/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const wanted = getIds(args, ctx, true);
  const props = getProperties(args, ['name', 'enabled', 'criteria', 'actions', 'canEdit']);
  const rows = listFilters(ctx.user.id).map(filterObject);
  const list = wanted ? rows.filter((r) => wanted.includes(r.id)) : rows;
  return {
    accountId: ctx.accountId,
    state: filterState(ctx.user.id),
    list: list.map((r) => pick(r, props)),
    notFound: wanted ? wanted.filter((id) => !rows.some((r) => r.id === id)) : [],
  };
});

method('Filter/set', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  checkSetSize(args);
  const userId = ctx.user.id;
  const oldState = filterState(userId);
  if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) throw new MethodError('stateMismatch', 'The filters changed');
  const created: Record<string, unknown> = {};
  const updated: Record<string, null> = {};
  const destroyed: string[] = [];
  const notCreated: Record<string, SetError> = {};
  const notUpdated: Record<string, SetError> = {};
  const notDestroyed: Record<string, SetError> = {};
  const bad = (k: string, why: string) => new SetError('invalidProperties', why, { properties: [k] });
  const current = (id: string) => (BAD_ID.test(id) ? listFilters(userId).find((f) => f.id === Number(id)) : undefined);

  /** Check what a person sent as the web's form is checked, and turn a label's mailbox id back into its row id. */
  function parse(input: Record<string, any>) {
    for (const k of Object.keys(input)) if (!['name', 'enabled', 'criteria', 'actions'].includes(k)) throw bad(k, `Can’t set ${k}`);
    const actions = isObject(input.actions) ? { ...input.actions } : input.actions;
    if (isObject(actions) && actions.labelId !== undefined && actions.labelId !== null) {
      const label = parseLabelId(actions.labelId);
      if (!label) throw bad('actions', 'Unknown label');
      actions.labelId = label.id;
    }
    const r = filterSchema.safeParse({ ...input, actions });
    if (!r.success) {
      const issue = r.error.issues[0];
      throw bad(String(issue.path[0] ?? 'filter'), `${issue.path.join('.') || 'body'}: ${issue.message}`);
    }
    if (r.data.actions.forwardTo) throw new SetError('forbidden', FORWARDS);
    return r.data;
  }

  for (const [cid, patch] of Object.entries<unknown>(isObject(args.create) ? args.create : {})) {
    try {
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      const f = parse(patch);
      const id = createFilter(userId, f);
      created[cid] = filterObject(listFilters(userId).find((x) => x.id === id)!);
      ctx.createdIds.set(cid, String(id));
    } catch (err) {
      notCreated[cid] = asSetError(err);
    }
  }
  for (const [id, patch] of Object.entries<unknown>(isObject(args.update) ? args.update : {})) {
    try {
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      const row = current(id);
      if (!row) throw new SetError('notFound', 'No such filter');
      if (row.actions.forwardTo) throw new SetError('forbidden', FORWARDS);
      const { id: _id, canEdit: _c, ...rest } = filterObject(row);
      let merged: Record<string, any>;
      try {
        merged = applyPatch(rest, patch);
      } catch (err) {
        throw new SetError('invalidPatch', (err as Error).message);
      }
      updateFilter(userId, row.id, parse(merged));
      updated[id] = null;
    } catch (err) {
      notUpdated[id] = asSetError(err);
    }
  }
  for (const id of Array.isArray(args.destroy) ? (args.destroy as unknown[]) : []) {
    const key = String(id);
    try {
      const row = current(key);
      if (!row) throw new SetError('notFound', 'No such filter');
      if (row.actions.forwardTo) throw new SetError('forbidden', FORWARDS);
      deleteFilter(userId, row.id);
      destroyed.push(key);
    } catch (err) {
      notDestroyed[key] = asSetError(err);
    }
  }
  return { accountId: ctx.accountId, oldState, newState: filterState(userId), created, updated, destroyed, notCreated, notUpdated, notDestroyed };
});

// ── Blocked senders ─────────────────────────────────────────────────────────

const blockedObject = (r: { id: number; pattern: string; created_at: number }) => ({ id: String(r.id), pattern: r.pattern, createdAt: utc(r.created_at) });
const blockedState = (userId: number) => sha256(JSON.stringify(listBlocked(userId).map(blockedObject))).slice(0, 16);

method('BlockedSender/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const wanted = getIds(args, ctx, true);
  const props = getProperties(args, ['pattern', 'createdAt']);
  const rows = listBlocked(ctx.user.id).map(blockedObject);
  const list = wanted ? rows.filter((r) => wanted.includes(r.id)) : rows;
  return {
    accountId: ctx.accountId,
    state: blockedState(ctx.user.id),
    list: list.map((r) => pick(r, props)),
    notFound: wanted ? wanted.filter((id) => !rows.some((r) => r.id === id)) : [],
  };
});

method('BlockedSender/set', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  checkSetSize(args);
  const userId = ctx.user.id;
  const oldState = blockedState(userId);
  if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) throw new MethodError('stateMismatch', 'The blocked senders changed');
  const created: Record<string, unknown> = {};
  const destroyed: string[] = [];
  const notCreated: Record<string, SetError> = {};
  const notUpdated: Record<string, SetError> = {};
  const notDestroyed: Record<string, SetError> = {};
  for (const [cid, patch] of Object.entries<unknown>(isObject(args.create) ? args.create : {})) {
    try {
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      for (const k of Object.keys(patch)) if (k !== 'pattern') throw new SetError('invalidProperties', `Can’t set ${k}`, { properties: [k] });
      const r = blockedSchema.safeParse(patch);
      if (!r.success) {
        const issue = r.error.issues[0];
        throw new SetError('invalidProperties', `${issue.path.join('.') || 'body'}: ${issue.message}`, { properties: [String(issue.path[0] ?? 'pattern')] });
      }
      addBlocked(userId, r.data.pattern);
      // Blocking an address twice keeps the first row (the web does the same).
      const row = listBlocked(userId).find((b) => b.pattern === r.data.pattern.trim().toLowerCase());
      if (!row) throw new SetError('invalidProperties', 'That pattern can’t be blocked', { properties: ['pattern'] });
      created[cid] = blockedObject(row);
      ctx.createdIds.set(cid, String(row.id));
    } catch (err) {
      notCreated[cid] = asSetError(err);
    }
  }
  for (const id of Object.keys(isObject(args.update) ? args.update : {})) notUpdated[id] = new SetError('invalidProperties', 'A blocked sender can’t be changed; remove it and add another');
  for (const id of Array.isArray(args.destroy) ? (args.destroy as unknown[]) : []) {
    const key = String(id);
    // The web answers ok whether or not the row existed; here an unknown id is told so.
    if (BAD_ID.test(key) && listBlocked(userId).some((b) => b.id === Number(key)) && removeBlocked(userId, Number(key))) destroyed.push(key);
    else notDestroyed[key] = new SetError('notFound', 'No such blocked sender');
  }
  return { accountId: ctx.accountId, oldState, newState: blockedState(userId), created, updated: {}, destroyed, notCreated, notUpdated, notDestroyed };
});
