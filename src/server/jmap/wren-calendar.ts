/**
 * The Calendar page over JMAP (CAP.wren; docs/jmap.md): CalendarEvent/query, /get and /set. The
 * person's own events are rows ("12"); invitations in their mail show as "i{email row id}" and can
 * be read, not changed (answer them with Invite/reply). Rules and messages are the web's
 * (services/calendar.ts).
 */
import { all, get } from '../db/index.js';
import { sha256 } from '../lib/crypto.js';
import { HttpError } from '../lib/http.js';
import { calendarEvents, checkRange, createEvent, deleteEvent, eventSchema, inviteFor, updateEvent, type CalendarEventRow } from '../services/calendar.js';
import type { CalendarItem } from '../../shared/types.js';
import { emailId, threadId } from './ids.js';
import { MethodError, SetError, asSetError } from './errors.js';
import { CAP, applyPatch, checkSetSize, getIds, getProperties, isObject, method, pick } from './request.js';

const PROPS = ['title', 'start', 'end', 'allDay', 'location', 'notes', 'recurring', 'canEdit', 'invite'] as const;
const SETTABLE = ['title', 'start', 'end', 'allDay', 'location', 'notes'];

const personalOnly = (ctx: { user: { id: number }; actor: { id: number } }) => {
  if (ctx.user.id !== ctx.actor.id) throw new MethodError('accountNotSupportedByMethod', 'The calendar belongs to a person, not a shared mailbox');
};

const utc = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
function parseDate(v: unknown, what: string): number {
  const ms = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw new MethodError('invalidArguments', `${what} is a UTC date like 2026-03-01T09:00:00Z`);
  return ms;
}

const ownObject = (r: CalendarEventRow) => ({
  id: String(r.id), title: r.title, start: utc(r.start_at), end: utc(r.end_at), allDay: !!r.all_day,
  location: r.location, notes: r.notes, recurring: false, canEdit: true, invite: null,
});

const ANSWER = { ACCEPTED: 'accepted', TENTATIVE: 'tentative', DECLINED: 'declined' } as const;

/** An invitation as the calendar shows it, with who's coming (from the email's calendar part). */
async function inviteObject(userId: number, item: CalendarItem) {
  const inv = item.invite!;
  const row = get<any>('SELECT id, thread_id, created_at, jmap_rev FROM messages WHERE id = ? AND user_id = ?', [inv.messageId, userId]);
  const view = row ? await inviteFor(userId, inv.messageId) : null;
  return {
    id: `i${inv.messageId}`, title: item.title, start: utc(item.start), end: utc(item.end), allDay: item.allDay,
    location: item.location, notes: item.notes || (view?.description ?? ''), recurring: inv.recurring, canEdit: false,
    invite: {
      emailId: row ? emailId(row) : null,
      threadId: row ? threadId({ id: row.thread_id, created_at: get<{ created_at: number }>('SELECT created_at FROM threads WHERE id = ?', [row.thread_id])?.created_at ?? 0 }) : null,
      answer: inv.answer ? ANSWER[inv.answer] : null,
      cancelled: inv.cancelled,
      canReply: !!view?.canReply,
      organizer: view?.organizer ?? null,
      attendees: view?.attendees ?? [],
    },
  };
}

function ownRows(userId: number) {
  return all<CalendarEventRow>('SELECT * FROM calendar_events WHERE user_id = ? ORDER BY start_at, id', [userId]);
}

/** Changes whenever one of the person's events does, or an invitation arrives or is answered. */
function calendarState(userId: number) {
  const h = [JSON.stringify(ownRows(userId))];
  for (const r of all<{ id: number; rsvp: string | null; invite: string }>(`SELECT id, rsvp, invite FROM messages WHERE user_id = ? AND invite <> '' AND folder NOT IN ('spam','trash','drafts') ORDER BY id`, [userId])) h.push(`${r.id}:${r.rsvp ?? ''}:${r.invite}`);
  return sha256(h.join('\n')).slice(0, 16);
}

method('CalendarEvent/query', CAP.wren, async (args, ctx) => {
  personalOnly(ctx);
  const from = parseDate(args.after, 'after');
  const to = parseDate(args.before, 'before');
  try {
    checkRange(from, to);
  } catch (err) {
    throw new MethodError('invalidArguments', (err as Error).message);
  }
  const { events, more } = await calendarEvents(ctx.user.id, from, to);
  const ids = events.map((e) => (e.id !== null ? String(e.id) : `i${e.invite!.messageId}`));
  return { accountId: ctx.accountId, queryState: calendarState(ctx.user.id), canCalculateChanges: false, position: 0, ids, total: ids.length, more };
});

method('CalendarEvent/get', CAP.wren, async (args, ctx) => {
  personalOnly(ctx);
  const wanted = getIds(args, ctx, true);
  const props = getProperties(args, PROPS);
  const own = ownRows(ctx.user.id);
  const out: Record<string, unknown>[] = [];
  const notFound: string[] = [];
  if (!wanted) {
    for (const r of own) out.push(ownObject(r));
  } else {
    for (const id of wanted) {
      if (/^\d{1,15}$/.test(id)) {
        const r = own.find((o) => o.id === Number(id));
        if (r) out.push(ownObject(r));
        else notFound.push(id);
      } else if (/^i\d{1,15}$/.test(id)) {
        const m = get<{ invite: string }>(`SELECT invite FROM messages WHERE id = ? AND user_id = ? AND invite <> ''`, [Number(id.slice(1)), ctx.user.id]);
        let facts: { start: number | null; end: number | null } | null = null;
        try {
          facts = m ? JSON.parse(m.invite) : null;
        } catch { /* unreadable: not found */ }
        const item =
          facts && facts.start !== null && facts.end !== null
            ? (await calendarEvents(ctx.user.id, facts.start, Math.max(facts.end, facts.start + 1))).events.find((e) => e.invite?.messageId === Number(id.slice(1)))
            : undefined;
        if (item) out.push(await inviteObject(ctx.user.id, item));
        else notFound.push(id);
      } else notFound.push(id);
    }
  }
  return { accountId: ctx.accountId, state: calendarState(ctx.user.id), list: out.map((o) => pick(o, props)), notFound };
});

method('CalendarEvent/set', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  checkSetSize(args);
  const userId = ctx.user.id;
  const oldState = calendarState(userId);
  if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) throw new MethodError('stateMismatch', 'The calendar changed');
  const created: Record<string, unknown> = {};
  const updated: Record<string, null> = {};
  const destroyed: string[] = [];
  const notCreated: Record<string, SetError> = {};
  const notUpdated: Record<string, SetError> = {};
  const notDestroyed: Record<string, SetError> = {};
  const bad = (k: string, why: string) => new SetError('invalidProperties', why, { properties: [k] });
  const invitation = () => new SetError('forbidden', 'Invitations can’t be changed here; answer them with Invite/reply');

  /** The patch's fields as the web's event form takes them (ms times), checked by the web's own schema. */
  function parse(fields: Record<string, unknown>) {
    for (const k of Object.keys(fields)) if (!SETTABLE.includes(k)) throw bad(k, `Can’t set ${k}`);
    const input: Record<string, unknown> = { ...fields };
    for (const k of ['start', 'end'] as const) {
      if (typeof input[k] !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(input[k] as string)) throw bad(k, `${k} is a UTC date like 2026-03-01T09:00:00Z`);
      input[k] = Date.parse(input[k] as string);
    }
    const r = eventSchema.safeParse(input);
    if (!r.success) {
      const issue = r.error.issues[0];
      throw bad(String(issue.path[0] ?? 'event'), `${issue.path.join('.') || 'body'}: ${issue.message}`);
    }
    return r.data;
  }
  const run = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      if (err instanceof HttpError || err instanceof SetError) throw err instanceof SetError ? err : asSetError(err);
      throw err;
    }
  };

  for (const [cid, patch] of Object.entries<unknown>(isObject(args.create) ? args.create : {})) {
    try {
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      const e = parse(patch);
      let id = 0;
      run(() => { id = createEvent(userId, e); });
      created[cid] = ownObject(get<CalendarEventRow>('SELECT * FROM calendar_events WHERE id = ?', [id])!);
      ctx.createdIds.set(cid, String(id));
    } catch (err) {
      notCreated[cid] = asSetError(err);
    }
  }
  for (const [id, patch] of Object.entries<unknown>(isObject(args.update) ? args.update : {})) {
    try {
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      if (/^i\d/.test(id)) throw invitation();
      const row = /^\d{1,15}$/.test(id) ? get<CalendarEventRow>('SELECT * FROM calendar_events WHERE id = ? AND user_id = ?', [Number(id), userId]) : undefined;
      if (!row) throw new SetError('notFound', 'Event not found');
      let merged: Record<string, any>;
      try {
        merged = applyPatch(ownObject(row), patch);
      } catch (err) {
        throw new SetError('invalidPatch', (err as Error).message);
      }
      const e = parse(Object.fromEntries(SETTABLE.map((k) => [k, merged[k]])));
      run(() => updateEvent(userId, row.id, e));
      updated[id] = null;
    } catch (err) {
      notUpdated[id] = asSetError(err);
    }
  }
  for (const id of Array.isArray(args.destroy) ? (args.destroy as unknown[]) : []) {
    const key = String(id);
    try {
      if (/^i\d/.test(key)) throw invitation();
      if (!/^\d{1,15}$/.test(key)) throw new SetError('notFound', 'Event not found');
      run(() => deleteEvent(userId, Number(key)));
      destroyed.push(key);
    } catch (err) {
      notDestroyed[key] = asSetError(err);
    }
  }
  return { accountId: ctx.accountId, oldState, newState: calendarState(userId), created, updated, destroyed, notCreated, notUpdated, notDestroyed };
});
