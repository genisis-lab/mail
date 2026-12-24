/**
 * Wren's JMAP methods for the person's own lists (CAP.wren; docs/jmap.md): contact import and
 * export, contact groups, saved searches, aliases, subscriptions and packages. Each does what the
 * web's route does, through the same code (src/server/services). Personal account only.
 */
import { all, IN_LIST, listParam } from '../db/index.js';
import { config } from '../config.js';
import { sha256 } from '../lib/crypto.js';
import { normalizeEmail } from '../lib/addr.js';
import { contactsFromVcard, createGroup, deleteGroup, exportContacts, groupSchema, groupsFor, importContacts, importSchema, parseInput, updateGroup } from '../services/contacts.js';
import { aliasCreatePolicy, aliasPatchSchema, aliasPolicy, aliasSchema, deleteAlias, listAliases, makeAlias, makeThrowaway, throwawayPolicy, throwawaySchema, updateAlias } from '../services/aliases.js';
import { createSearch, deleteSearch, listSearches, searchPatchSchema, searchSchema, updateSearch } from '../services/saved-searches.js';
import { listSubscriptions, recentPackages } from '../services/mail-lists.js';
import { cardId, rows as contactRows } from './contacts.js';
import { MethodError, SetError } from './errors.js';
import { emailId, threadId } from './ids.js';
import { CAP, getIds, getProperties, isObject, method, pick, resolveId } from './request.js';
import { rowId, runSet, utcDate } from './set.js';

const personalOnly = (ctx: { user: { id: number }; actor: { id: number } }) => {
  if (ctx.user.id !== ctx.actor.id) throw new MethodError('accountNotSupportedByMethod', 'This is your own, not a shared mailbox’s');
};
const stateOf = (list: unknown) => sha256(JSON.stringify(list)).slice(0, 16);
const bad = (k: string, why: string) => new SetError('invalidProperties', why, { properties: [k] });

/** Check a patch's keys: each of `allowed`, nothing else. */
function onlyKeys(patch: Record<string, unknown>, allowed: string[]) {
  for (const k of Object.keys(patch)) if (!allowed.includes(k)) throw bad(k, `Can’t set ${k}`);
}

/** The /get answer for a list of objects with string ids. */
function getAnswer(args: Record<string, any>, ctx: { accountId: string; user: { id: number }; createdIds: Map<string, string> }, all_: { id: string }[], known: string[], state: string) {
  const wanted = getIds(args, ctx as any, true);
  const props = getProperties(args, known);
  const list = wanted ? all_.filter((o) => wanted.includes(o.id)) : all_;
  return {
    accountId: ctx.accountId,
    state,
    list: list.map((o) => pick(o as Record<string, unknown>, props)),
    notFound: wanted ? wanted.filter((id) => !all_.some((o) => o.id === id)) : [],
  };
}

// ── Contact import and export ───────────────────────────────────────────────

const VCARD_MAX = 5_000_000;

/** Add the people in a vCard file to your contacts, as the web's Import does: existing ones keep their details unless the file has more. */
method('ContactCard/import', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  if (typeof args.vcard !== 'string' || !args.vcard.trim()) throw new MethodError('invalidArguments', 'vcard is the text of a .vcf file');
  if (args.vcard.length > VCARD_MAX) throw new MethodError('requestTooLarge', 'That file is too large to import in one go');
  const contacts = contactsFromVcard(args.vcard);
  if (!contacts.length) throw new MethodError('invalidArguments', 'There are no contacts with an email address in that file');
  if (contacts.length > 5000) throw new MethodError('invalidArguments', 'Import up to 5,000 contacts at a time');
  return { accountId: ctx.accountId, ...importContacts(ctx.user.id, parseInput(importSchema, contacts)) };
});

/** Your saved contacts as a vCard file, as the web's Export does. */
method('ContactCard/export', CAP.wren, (_args, ctx) => {
  personalOnly(ctx);
  return { accountId: ctx.accountId, vcard: exportContacts(ctx.user.id, 'vcf') };
});

// ── Contact groups ──────────────────────────────────────────────────────────

const GROUP_PROPS = ['name', 'contactIds', 'members'];

/** Groups as objects: contactIds are the members who are cards of yours; members is everyone, as the web keeps it. */
function groupObjects(userId: number) {
  const byEmail = new Map(contactRows(userId).map((r) => [r.email.toLowerCase(), cardId(r)]));
  return groupsFor(userId).map((g) => ({
    id: String(g.id),
    name: g.name,
    contactIds: g.members.map((m) => byEmail.get(m.address.toLowerCase())).filter((id): id is string => !!id),
    members: g.members,
  }));
}
const groupState = (userId: number) => stateOf(groupObjects(userId));

method('ContactGroup/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  return getAnswer(args, ctx, groupObjects(ctx.user.id), GROUP_PROPS, groupState(ctx.user.id));
});

method('ContactGroup/set', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const userId = ctx.user.id;
  /** name, and the members from either contactIds (ContactCard ids) or members ({address, name}). */
  const fields = (patch: Record<string, any>, current?: { name: string; members: { address: string; name: string }[] }) => {
    onlyKeys(patch, GROUP_PROPS);
    if (patch.contactIds !== undefined && patch.members !== undefined) throw bad('members', 'Give contactIds or members, not both');
    let members = current?.members ?? [];
    if (patch.contactIds !== undefined) {
      if (!Array.isArray(patch.contactIds) || patch.contactIds.some((i: unknown) => typeof i !== 'string')) throw bad('contactIds', 'contactIds is a list of contact ids');
      const known = new Map(contactRows(userId).map((r) => [cardId(r), r]));
      members = patch.contactIds.map((i: string) => {
        const r = known.get(String(resolveId(ctx, i)));
        if (!r) throw bad('contactIds', `No such contact ${i}`);
        return { address: r.email, name: r.name };
      });
    } else if (patch.members !== undefined) {
      members = patch.members;
    }
    return parseInput(groupSchema, { name: patch.name ?? current?.name, members });
  };
  return runSet(args, ctx, {
    state: () => groupState(userId),
    create: (patch) => {
      const id = createGroup(userId, fields(patch));
      return { id: String(id), object: groupObjects(userId).find((g) => g.id === String(id)) };
    },
    update: (id, patch) => {
      const n = rowId(id, 'group');
      const current = groupObjects(userId).find((g) => g.id === String(n));
      if (!current) throw new SetError('notFound', 'No such group');
      updateGroup(userId, n, fields(patch, current));
    },
    destroy: (id) => deleteGroup(userId, rowId(id, 'group')),
  });
});

// ── Saved searches ──────────────────────────────────────────────────────────

const searchObjects = (userId: number) => listSearches(userId).map((s) => ({ ...s, id: String(s.id) }));

method('SavedSearch/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const list = searchObjects(ctx.user.id);
  return getAnswer(args, ctx, list, ['name', 'query', 'position'], stateOf(list));
});

method('SavedSearch/set', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const userId = ctx.user.id;
  return runSet(args, ctx, {
    state: () => stateOf(searchObjects(userId)),
    create: (patch) => {
      onlyKeys(patch, ['name', 'query']);
      const s = createSearch(userId, parseInput(searchSchema, patch));
      return { id: String(s.id), object: { ...s, id: String(s.id) } };
    },
    update: (id, patch) => {
      onlyKeys(patch, ['name', 'query', 'position']);
      updateSearch(userId, rowId(id, 'saved search'), parseInput(searchPatchSchema, patch));
    },
    destroy: (id) => deleteSearch(userId, rowId(id, 'saved search')),
  });
});

// ── Aliases and sign-up addresses ───────────────────────────────────────────

const ALIAS_PROPS = ['address', 'name', 'kind', 'own', 'enabled', 'throwaway', 'description', 'created', 'received', 'lastReceived'];

const aliasObject = (a: ReturnType<typeof listAliases>[number]) => ({
  id: String(a.id),
  address: a.address,
  name: a.name,
  kind: a.kind,
  own: a.own,
  enabled: a.enabled,
  throwaway: a.throwaway,
  description: a.description,
  created: utcDate(a.createdAt),
  received: a.received,
  lastReceived: a.lastReceivedAt === null ? null : utcDate(a.lastReceivedAt),
});
const aliasObjects = (userId: number) => listAliases(userId).map(aliasObject);
/** How much mail an address has had changes all the time, so the state leaves it out. */
const aliasState = (userId: number) => stateOf(aliasObjects(userId).map(({ received: _r, lastReceived: _l, ...rest }) => rest));

/** Your mailbox address, your aliases and sign-up addresses, and (as `policy`, `domains`) what the web's form needs to make more. */
method('Alias/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const policy = aliasPolicy(ctx.user.id);
  return {
    ...getAnswer(args, ctx, aliasObjects(ctx.user.id), ALIAS_PROPS, aliasState(ctx.user.id)),
    domains: [policy.domain],
    policy,
  };
});

method('Alias/set', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const user = ctx.user;
  const made = (id: number) => ({ id: String(id), object: aliasObjects(user.id).find((a) => a.id === String(id)) });
  return runSet(args, ctx, {
    state: () => aliasState(user.id),
    create: (patch) => {
      if (patch.throwaway === true) {
        onlyKeys(patch, ['throwaway', 'label', 'description']);
        const policy = throwawayPolicy(user.id);
        return made(makeThrowaway(user, parseInput(throwawaySchema, { label: patch.label, description: patch.description }), policy).id);
      }
      if (patch.throwaway !== undefined && patch.throwaway !== false) throw bad('throwaway', 'throwaway is true or false');
      onlyKeys(patch, ['throwaway', 'localPart', 'name']);
      const policy = aliasCreatePolicy(user.id);
      return made(makeAlias(user, parseInput(aliasSchema, { localPart: patch.localPart, name: patch.name }), policy).id);
    },
    update: (id, patch) => {
      onlyKeys(patch, ['enabled', 'description']);
      updateAlias(user.id, rowId(id, 'alias'), parseInput(aliasPatchSchema, patch));
    },
    destroy: (id) => deleteAlias(user.id, rowId(id, 'alias')),
  });
});

// ── Subscriptions and packages ──────────────────────────────────────────────

/** JMAP email ids for message row ids. */
function emailIds(messageIds: number[]): Map<number, string> {
  if (!messageIds.length) return new Map();
  const rows = all<{ id: number; thread_id: number; created_at: number; jmap_rev: number }>(`SELECT id, thread_id, created_at, jmap_rev FROM messages WHERE id IN ${IN_LIST}`, [listParam(messageIds)]);
  return new Map(rows.map((r) => [r.id, emailId(r)]));
}

const SUB_PROPS = ['sender', 'name', 'recent', 'total', 'lastAt', 'emailId', 'unsubscribedAt'];

method('Subscription/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const subs = listSubscriptions(ctx.user.id);
  const ids = emailIds(subs.map((s) => s.messageId));
  const list = subs.map((s) => ({
    id: s.sender,
    sender: s.sender,
    name: s.name,
    recent: s.recent,
    total: s.total,
    lastAt: utcDate(s.lastAt),
    emailId: ids.get(s.messageId) ?? null,
    unsubscribedAt: s.unsubscribedAt === null ? null : utcDate(s.unsubscribedAt),
  }));
  // The ids are addresses; ask for them in any case.
  const lowered = { ...args, ids: Array.isArray(args.ids) ? args.ids.map((i: unknown) => (typeof i === 'string' ? normalizeEmail(i) : i)) : args.ids };
  return getAnswer(lowered, ctx, list, SUB_PROPS, stateOf(list));
});

const PACKAGE_PROPS = ['emailId', 'threadId', 'status', 'statusAt', 'eta', 'merchant', 'carrier', 'tracking', 'order', 'item', 'items', 'image', 'imageUrl', 'orderUrl', 'trackUrl', 'emails'];

method('Package/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const parcels = recentPackages(ctx.user.id);
  const ids = emailIds(parcels.map((p) => p.messageId));
  const threads = parcels.length
    ? new Map(all<{ id: number; created_at: number }>(`SELECT id, created_at FROM threads WHERE user_id = ? AND id IN ${IN_LIST}`, [ctx.user.id, listParam(parcels.map((p) => p.threadId))]).map((t) => [t.id, threadId(t)]))
    : new Map<number, string>();
  const base = config.publicUrl.replace(/\/+$/, '');
  const list = parcels.flatMap((p) => {
    const id = ids.get(p.messageId);
    return id
      ? [
          {
            id,
            emailId: id,
            threadId: threads.get(p.threadId) ?? null,
            status: p.status,
            statusAt: utcDate(p.statusAt),
            eta: p.eta === null ? null : utcDate(p.eta),
            merchant: p.merchant,
            carrier: p.carrier,
            tracking: p.tracking,
            order: p.order,
            item: p.item,
            items: p.items,
            image: p.image,
            imageUrl: p.imageUrl ? `${base}${p.imageUrl}` : null,
            orderUrl: p.orderUrl,
            trackUrl: p.trackUrl,
            emails: p.emails,
          },
        ]
      : [];
  });
  return getAnswer(args, ctx, list, PACKAGE_PROPS, stateOf(list));
});
