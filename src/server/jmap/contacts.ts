/**
 * JMAP Contacts (RFC 9610): the people Wren suggests as you type, and your own contacts.
 * Two address books: "contacts" (the ones you saved, which ContactCard/set changes) and
 * "recent" (people you've written to, collected as you send; read only).
 */
import { all, get } from '../db/index.js';
import { contactSchema, deleteContact, parseInput, saveContact, updateContact } from '../services/contacts.js';
import { normalizeEmail } from '../lib/addr.js';
import { sha256 } from '../lib/crypto.js';
import { MethodError, SetError } from './errors.js';
import { runSet } from './set.js';
import { CAP, getIds, getProperties, isObject, LIMITS, method, pick } from './request.js';

export interface ContactRow {
  id: number;
  email: string;
  name: string;
  phone: string;
  company: string;
  notes: string;
  saved: number;
  created_at: number;
}

const BOOKS = [
  { id: 'contacts', name: 'Contacts', sortOrder: 0, isDefault: true },
  { id: 'recent', name: 'People you’ve written to', sortOrder: 1, isDefault: false },
];

const ORDER = 'ORDER BY saved DESC, times_contacted DESC, last_contacted_at DESC, id';
export const cardId = (r: ContactRow) => `K${r.id}C${r.created_at}`;

/** A stable UUID for the card, so other systems can tell it's the same person. */
function uid(userId: number, email: string) {
  const h = sha256(`wren-contact:${userId}:${email.toLowerCase()}`);
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function card(userId: number, r: ContactRow): Record<string, unknown> {
  return {
    id: cardId(r),
    '@type': 'Card',
    version: '1.0',
    uid: uid(userId, r.email),
    kind: 'individual',
    addressBookIds: { [r.saved ? 'contacts' : 'recent']: true },
    name: r.name ? { '@type': 'Name', full: r.name } : null,
    emails: { e1: { '@type': 'EmailAddress', address: r.email } },
    phones: r.phone ? { p1: { '@type': 'Phone', number: r.phone } } : null,
    organizations: r.company ? { o1: { '@type': 'Organization', name: r.company } } : null,
    notes: r.notes ? { n1: { '@type': 'Note', note: r.notes } } : null,
  };
}

const CARD_PROPS = ['@type', 'version', 'uid', 'kind', 'addressBookIds', 'name', 'emails', 'phones', 'organizations', 'notes'];
export const rows = (userId: number, where = '', params: unknown[] = []) =>
  all<ContactRow>(`SELECT id, email, name, phone, company, notes, saved, created_at FROM contacts WHERE user_id = ? ${where} ${ORDER}`, [userId, ...params]);

/** No change log for contacts: the state is a hash of them, and /changes only says whether anything changed. */
export const cardState = (userId: number) => sha256(JSON.stringify(rows(userId).map((r) => [r.id, r.saved, r.email, r.name, r.phone, r.company, r.notes]))).slice(0, 16);
const bookState = sha256(JSON.stringify(BOOKS)).slice(0, 16);

function changes(args: Record<string, any>, ctx: { accountId: string }, state: string) {
  if (typeof args.sinceState !== 'string') throw new MethodError('invalidArguments', 'sinceState is required');
  if (args.sinceState !== state) throw new MethodError('cannotCalculateChanges', 'Get them again');
  return { accountId: ctx.accountId, oldState: state, newState: state, hasMoreChanges: false, created: [], updated: [], destroyed: [] };
}

method('AddressBook/get', CAP.contacts, (args, ctx) => {
  const wanted = getIds(args, ctx, true);
  const props = getProperties(args, ['name', 'description', 'sortOrder', 'isDefault', 'isSubscribed', 'shareWith', 'myRights']);
  const full = BOOKS.map((b) => ({ ...b, description: null, isSubscribed: true, shareWith: null, myRights: { mayRead: true, mayWrite: false, mayShare: false, mayDelete: false } }));
  return {
    accountId: ctx.accountId,
    state: bookState,
    list: full.filter((b) => !wanted || wanted.includes(b.id)).map((b) => pick(b, props)),
    notFound: (wanted ?? []).filter((id) => !BOOKS.some((b) => b.id === id)),
  };
});

method('AddressBook/changes', CAP.contacts, (args, ctx) => changes(args, ctx, bookState));

method('ContactCard/get', CAP.contacts, (args, ctx) => {
  const wanted = getIds(args, ctx, false)!;
  const props = getProperties(args, CARD_PROPS);
  const nums = wanted.map((id) => Number(/^K(\d{1,15})C\d{1,15}$/.exec(id)?.[1])).filter(Boolean);
  const byId = new Map(rows(ctx.user.id, 'AND id IN (SELECT value FROM json_each(?))', [JSON.stringify(nums)]).map((r) => [cardId(r), r]));
  const list: unknown[] = [];
  const notFound: string[] = [];
  for (const id of wanted) {
    const r = byId.get(id);
    if (r) list.push(pick(card(ctx.user.id, r), props));
    else notFound.push(id);
  }
  return { accountId: ctx.accountId, state: cardState(ctx.user.id), list, notFound };
});

method('ContactCard/changes', CAP.contacts, (args, ctx) => changes(args, ctx, cardState(ctx.user.id)));

const FILTERS = ['text', 'name', 'email', 'inAddressBook'];

method('ContactCard/query', CAP.contacts, (args, ctx) => {
  const filter: Record<string, string> = args.filter ?? {};
  if (!isObject(filter) || Object.keys(filter).some((k) => !FILTERS.includes(k) || typeof filter[k] !== 'string')) {
    throw new MethodError('unsupportedFilter', `Filter by ${FILTERS.join(', ')}, each a string`);
  }
  if (Array.isArray(args.sort) && args.sort.length) throw new MethodError('unsupportedSort', 'Cards come best match first: saved contacts, then the people you write to most');
  const where: string[] = [];
  const params: unknown[] = [];
  const match = (columns: string[], text: string) => {
    where.push(`(${columns.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    params.push(...columns.map(() => `%${text.replace(/[\\%_]/g, '\\$&')}%`));
  };
  if (filter.text) match(['email', 'name', 'company'], filter.text);
  if (filter.name) match(['name'], filter.name);
  if (filter.email) match(['email'], filter.email);
  if (filter.inAddressBook) {
    where.push('saved = ?');
    params.push(({ contacts: 1, recent: 0 } as Record<string, number>)[filter.inAddressBook] ?? -1);
  }
  const ids = rows(ctx.user.id, where.map((w) => `AND ${w}`).join(' '), params).map(cardId);
  const position = Math.max(0, Number(args.position) || 0);
  const limit = Math.min(LIMITS.maxObjectsInGet, Number(args.limit) > 0 ? Number(args.limit) : LIMITS.maxObjectsInGet);
  return {
    accountId: ctx.accountId,
    queryState: cardState(ctx.user.id),
    canCalculateChanges: false,
    position,
    ids: ids.slice(position, position + limit),
    ...(args.calculateTotal ? { total: ids.length } : {}),
  };
});

method('ContactCard/queryChanges', CAP.contacts, () => {
  throw new MethodError('cannotCalculateChanges', 'Run ContactCard/query again');
});

// ── Changing your own contacts ──────────────────────────────────────────────

const parseCardId = (id: string) => {
  const m = /^K(\d{1,15})C(\d{1,15})$/.exec(id);
  return m ? { id: Number(m[1]), createdAt: Number(m[2]) } : null;
};

/** One of the person's saved cards, or the error a /set record gets. */
function ownCard(userId: number, id: string): ContactRow {
  const key = parseCardId(id);
  const row = key ? rows(userId, 'AND id = ? AND created_at = ?', [key.id, key.createdAt])[0] : undefined;
  if (!row) throw new SetError('notFound', 'No such contact');
  if (!row.saved) throw new SetError('forbidden', 'People you’ve written to can’t be changed here. Create a card with their address to save them as a contact');
  return row;
}

const invalid = (k: string, why: string) => new SetError('invalidProperties', why, { properties: [k] });
const IGNORED = ['id', '@type', 'version', 'uid', 'kind'];
const WRITABLE = ['addressBookIds', 'name', 'emails', 'phones', 'organizations', 'notes'];

/** Set `value` at a patch path ("emails/e1/address") of a plain object; null removes it. */
function setPath(target: Record<string, any>, path: string, value: unknown) {
  const parts = path.split('/').map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
  let obj = target;
  for (const part of parts.slice(0, -1)) {
    if ((obj[part] === null || obj[part] === undefined) && value !== null) obj[part] = {};
    if (!isObject(obj[part])) throw new SetError('invalidPatch', `${part} is not an object`);
    obj = obj[part];
  }
  const last = parts[parts.length - 1];
  if (value === null) delete obj[last];
  else obj[last] = value;
}

/** The first value of a JSContact map ("emails": {"e1": {...}}), read with `field`. */
function first(card: Record<string, any>, key: string, field: string): unknown {
  const map = card[key];
  if (map === null || map === undefined) return undefined;
  if (!isObject(map)) throw invalid(key, `${key} is an object of entries`);
  const entries = Object.values(map);
  if (key === 'emails' && entries.length > 1) throw invalid(key, 'A contact has one email address');
  const e = entries[0];
  if (e === undefined) return undefined;
  if (!isObject(e)) throw invalid(key, `Each entry of ${key} is an object`);
  return e[field];
}

/** What the web's contact form takes, read from a card, and checked as the route checks it. */
function contactFromCard(card: Record<string, any>) {
  for (const k of Object.keys(card)) if (!WRITABLE.includes(k) && !IGNORED.includes(k)) throw invalid(k, `Can’t set ${k}`);
  if (card.addressBookIds !== undefined) {
    const ids = card.addressBookIds;
    if (!isObject(ids) || Object.keys(ids).length !== 1 || ids.contacts !== true) throw invalid('addressBookIds', 'A contact belongs to the "contacts" address book');
  }
  if (card.name !== null && card.name !== undefined && !isObject(card.name)) throw invalid('name', 'name is an object with a full name');
  const name = card.name?.full;
  return parseInput(contactSchema, {
    email: first(card, 'emails', 'address'),
    name: name ?? undefined,
    phone: first(card, 'phones', 'number') ?? undefined,
    company: first(card, 'organizations', 'name') ?? undefined,
    notes: first(card, 'notes', 'note') ?? undefined,
  });
}

method('ContactCard/set', CAP.contacts, (args, ctx) => {
  if (ctx.user.id !== ctx.actor.id) throw new MethodError('accountNotSupportedByMethod', 'Shared mailboxes have no contacts of their own here');
  const userId = ctx.user.id;
  /** Another card already has this address. */
  const duplicate = (email: string, exceptId: number) => !!get('SELECT 1 FROM contacts WHERE user_id = ? AND email = ? AND id != ?', [userId, normalizeEmail(email), exceptId]);
  return runSet(args, ctx, {
    state: () => cardState(userId),
    create: (patch) => {
      const input = contactFromCard(patch);
      // As the web's Add contact: an address you already have is updated and kept as a saved contact.
      saveContact(userId, input);
      const row = rows(userId, 'AND email = ?', [normalizeEmail(input.email)])[0];
      return { id: cardId(row), object: card(userId, row) };
    },
    update: (id, patch) => {
      const row = ownCard(userId, id);
      const next = structuredClone(card(userId, row));
      for (const [path, value] of Object.entries(patch)) {
        if (!path.split('/')[0] || path.includes('//')) throw new SetError('invalidPatch', `Bad patch path ${path}`);
        setPath(next, path, value);
      }
      const input = contactFromCard(next);
      if (duplicate(input.email, row.id)) throw invalid('emails', 'You already have a contact with that address');
      updateContact(userId, row.id, input);
    },
    destroy: (id) => {
      const row = ownCard(userId, id);
      deleteContact(userId, row.id);
    },
  });
});
