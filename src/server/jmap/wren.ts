/**
 * Wren's own JMAP additions (CAP.wren; docs/jmap.md): answering calendar invitations and
 * unsubscribing from a mailing list, the PGP keys the web app keeps, and the person's Wren
 * preferences (default From and signatures). The Email "invite",
 * "canUnsubscribe" and "unsubscribed" properties are in email.ts, and
 * EmailSubmission's "privateLinkDays" in submission.ts.
 */
import { all, get, insert, IN_LIST, listParam, now, run } from '../db/index.js';
import { isEmail, normalizeEmail } from '../lib/addr.js';
import { sha256 } from '../lib/crypto.js';
import { HttpError } from '../lib/http.js';
import { replyToInvite } from '../services/calendar.js';
import { applyThreadAction, type ThreadAction } from '../mail/threads.js';
import { retryOutbox, processQueue } from '../mail/outbound.js';
import { revokeLink } from '../mail/private.js';
import { sendNow } from '../mail/send.js';
import { getSetting } from '../settings.js';
import { raiseAlert } from '../services/alerts.js';
import { audit } from '../services/audit.js';
import { lookupKeys } from '../services/pgp.js';
import { unsubscribe } from '../services/unsubscribe.js';
import { loadRows } from './email.js';
import { getPrefs, getUser, identities, savePrefs } from '../services/users.js';
import { parseThreadId } from './ids.js';
import { MethodError, SetError } from './errors.js';
import { CAP, getIds, getProperties, isObject, method, pick, resolveId } from './request.js';

const RSVP = { accepted: 'ACCEPTED', tentative: 'TENTATIVE', declined: 'DECLINED' } as const;

/** Accept, maybe or decline the invitation in an email, as the web app's invite card does. */
method('Invite/reply', CAP.wren, async (args, ctx) => {
  if (!ctx.canSend) throw new MethodError('forbidden', 'You can read this shared mailbox, but not send from it');
  const status = RSVP[args.status as keyof typeof RSVP];
  if (!status) throw new MethodError('invalidArguments', 'status is accepted, tentative or declined');
  const comment = args.comment ?? '';
  if (typeof comment !== 'string' || comment.length > 2000) throw new MethodError('invalidArguments', 'comment is up to 2000 characters');
  const emailId = String(resolveId(ctx, args.emailId));
  const row = loadRows(ctx.user.id, [emailId]).get(emailId);
  if (!row) throw new MethodError('invalidArguments', 'No such email');
  try {
    const r = await replyToInvite(ctx.user.id, row.id, status, comment, ctx.actor.id);
    return { accountId: ctx.accountId, emailId, status: args.status, to: r.to };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new MethodError('invalidArguments', (err as Error).message);
  }
});

/** Unsubscribe from the list an email came from, as the web app's Unsubscribe button does. */
method('MailingList/unsubscribe', CAP.wren, async (args, ctx) => {
  // It may send mail (an unsubscribe request from the mailbox's address).
  if (!ctx.canSend) throw new MethodError('forbidden', 'You can read this shared mailbox, but not send from it');
  const emailId = String(resolveId(ctx, args.emailId));
  const row = loadRows(ctx.user.id, [emailId]).get(emailId);
  if (!row) throw new MethodError('invalidArguments', 'No such email');
  try {
    return { accountId: ctx.accountId, emailId, ...(await unsubscribe(ctx.user.id, row.id)) };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new MethodError('invalidArguments', (err as Error).message);
  }
});

/** Recipients' public keys, as the web app finds them: { address: [{ fingerprint, armored }] }. */
method('PgpKey/lookup', CAP.wren, (args, ctx) => {
  const list = args.addresses;
  if (!Array.isArray(list) || list.length > 100 || list.some((a) => typeof a !== 'string' || a.length > 254)) {
    throw new MethodError('invalidArguments', 'addresses is a list of up to 100 email addresses');
  }
  return { accountId: ctx.accountId, keys: lookupKeys(ctx.user.id, list.map((a: string) => a.trim().toLowerCase())) };
});

/** The person's private key backup, encrypted with their passphrase in the browser; the server never sees either. */
method('PgpBackup/get', CAP.wren, (args, ctx) => {
  if (ctx.user.id !== ctx.actor.id) throw new MethodError('accountNotSupportedByMethod', 'Shared mailboxes have no key backup');
  const wanted = getIds(args, ctx, true);
  const props = getProperties(args, ['fingerprint', 'armored', 'updatedAt']);
  const b = get<{ fingerprint: string; armored: string; updated_at: number }>('SELECT fingerprint, armored, updated_at FROM pgp_backups WHERE user_id = ?', [ctx.user.id]);
  const found = !!b && (!wanted || wanted.includes('singleton'));
  return {
    accountId: ctx.accountId,
    state: sha256(`${b?.fingerprint}/${b?.updated_at}`).slice(0, 16),
    list: found ? [pick({ id: 'singleton', fingerprint: b.fingerprint, armored: b.armored, updatedAt: new Date(b.updated_at).toISOString().replace(/\.\d{3}Z$/, 'Z') }, props)] : [],
    notFound: wanted ? wanted.filter((id) => id !== 'singleton' || !b) : [],
  };
});

// ── Preferences ─────────────────────────────────────────────────────────────

/**
 * The person's Wren settings that a mail app can show and change, so they match on the web: which
 * address new mail is from, the default signature and each address's own, and whether replies get
 * the signature. Settings that guard the account (forwarding, sign-in alerts, 2-step sign-in) are
 * left out on purpose: an app password reads mail, it doesn't get to send it elsewhere for good or
 * hide new sign-ins. Those stay on the web, behind the account password.
 */
function preferences(userId: number) {
  const p = getPrefs(userId);
  return {
    id: 'singleton',
    defaultFrom: p.defaultFrom,
    signature: p.signature,
    signatures: p.signatures,
    signatureOnReplies: p.signatureOnReplies,
    undoSendSeconds: p.undoSendSeconds,
    showImages: p.showImages,
    inboxTabs: p.inboxTabs,
    senderPictures: p.senderPictures,
    // Read-only: they guard the account, so an app can show them but not change them.
    forwardingTo: p.forwarding.enabled && p.forwarding.to ? p.forwarding.to : null,
    sendingPaused: !!getUser(userId)?.send_paused_at,
    retention: { trashDays: getSetting('retention.trashDays'), spamDays: getSetting('retention.spamDays') },
  };
}

const preferencesState = (userId: number) => sha256(JSON.stringify(preferences(userId))).slice(0, 16);

const personalOnly = (ctx: { user: { id: number }; actor: { id: number } }) => {
  if (ctx.user.id !== ctx.actor.id) throw new MethodError('accountNotSupportedByMethod', 'A shared mailbox’s settings are set by an administrator');
};

method('Preferences/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const wanted = getIds(args, ctx, true);
  const props = getProperties(args, ['defaultFrom', 'signature', 'signatures', 'signatureOnReplies', 'undoSendSeconds', 'showImages', 'inboxTabs', 'senderPictures', 'forwardingTo', 'sendingPaused', 'retention']);
  const found = !wanted || wanted.includes('singleton');
  return {
    accountId: ctx.accountId,
    state: preferencesState(ctx.user.id),
    list: found ? [pick(preferences(ctx.user.id), props)] : [],
    notFound: wanted ? wanted.filter((id) => id !== 'singleton') : [],
  };
});

method('Preferences/set', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const userId = ctx.user.id;
  const oldState = preferencesState(userId);
  if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) throw new MethodError('stateMismatch', 'The preferences changed');
  const updated: Record<string, null> = {};
  const notUpdated: Record<string, SetError> = {};
  for (const [id, patch] of Object.entries<unknown>(isObject(args.update) ? args.update : {})) {
    try {
      if (id !== 'singleton') throw new SetError('notFound', 'The preferences are "singleton"');
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      const prefs = getPrefs(userId);
      const mine = identities(userId).map((i) => i.address.toLowerCase());
      const next = { ...prefs, signatures: { ...prefs.signatures } };
      const bad = (k: string, why: string) => new SetError('invalidProperties', why, { properties: [k] });
      const signature = (k: string, v: unknown) => {
        if (typeof v !== 'string' || v.length > 20_000) throw bad(k, 'A signature is HTML, up to 20,000 characters');
        return v.trim() ? v : '';
      };
      for (const [k, val] of Object.entries(patch)) {
        if (k === 'defaultFrom') {
          if (typeof val !== 'string' || (val && !mine.includes(val.toLowerCase()))) throw bad(k, 'Pick one of your own addresses, or "" for your mailbox');
          next.defaultFrom = val.toLowerCase();
        } else if (k === 'signature') {
          next.signature = signature(k, val);
        } else if (k === 'signatureOnReplies') {
          if (typeof val !== 'boolean') throw bad(k, 'signatureOnReplies is true or false');
          next.signatureOnReplies = val;
        } else if (k === 'undoSendSeconds') {
          if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 30) throw bad(k, 'undoSendSeconds is a whole number from 0 to 30');
          next.undoSendSeconds = val;
        } else if (k === 'showImages') {
          if (val !== 'ask' && val !== 'always') throw bad(k, 'showImages is "ask" or "always"');
          next.showImages = val;
        } else if (k === 'inboxTabs' || k === 'senderPictures') {
          if (typeof val !== 'boolean') throw bad(k, `${k} is true or false`);
          next[k] = val;
        } else if (k === 'forwardingTo' || k === 'sendingPaused' || k === 'retention') {
          throw bad(k, `${k} is read-only`);
        } else if (k === 'signatures') {
          // The whole map, as the web app saves it.
          if (!isObject(val)) throw bad(k, 'signatures maps your addresses to their signatures');
          next.signatures = {};
          for (const [address, html] of Object.entries(val)) {
            if (!mine.includes(address.toLowerCase())) throw bad(k, `${address} isn’t one of your addresses`);
            const s = signature(k, html);
            if (s) next.signatures[address.toLowerCase()] = s;
          }
        } else if (k.startsWith('signatures/')) {
          // A patch of one address's signature (RFC 8620 5.3); null or "" removes it.
          const address = k.slice('signatures/'.length).replace(/~1/g, '/').replace(/~0/g, '~').toLowerCase();
          if (!mine.includes(address)) throw bad(k, `${address} isn’t one of your addresses`);
          const s = val === null ? '' : signature(k, val);
          if (s) next.signatures[address] = s;
          else delete next.signatures[address];
        } else {
          throw bad(k, `Can’t set ${k}`);
        }
      }
      savePrefs(userId, next);
      updated[id] = null;
    } catch (err) {
      notUpdated[id] = err instanceof SetError ? err : new SetError('invalidProperties', (err as Error).message);
    }
  }
  const singleton = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, new SetError('singleton', 'There is only one set of preferences')]));
  return {
    accountId: ctx.accountId,
    oldState,
    newState: preferencesState(userId),
    created: {},
    updated,
    destroyed: [],
    notCreated: singleton(Object.keys(isObject(args.create) ? args.create : {})),
    notUpdated,
    notDestroyed: singleton(Array.isArray(args.destroy) ? (args.destroy as string[]) : []),
  };
});

// ── Actions the web app has on a conversation, a message or a sender ───────

const noSend = () => new MethodError('forbidden', 'You can read this shared mailbox, but not send from it');

/** A message of this account, as the row the web routes work on. */
function ownEmail(ctx: { user: { id: number }; createdIds: Map<string, string> }, args: Record<string, any>) {
  const id = String(resolveId(ctx as any, args.emailId));
  const row = loadRows(ctx.user.id, [id]).get(id);
  if (!row) throw new MethodError('invalidArguments', 'No such email');
  return { id, row };
}

const FUTURE = 'at is a UTCDate in the future';

/** Mute, categorize, follow up on or merge conversations, as the web's conversation menu does. */
method('Thread/act', CAP.wren, (args, ctx) => {
  const ids = args.threadIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 500) throw new MethodError('invalidArguments', 'threadIds is a list of 1 to 500 thread ids');
  if (!isObject(args.action)) throw new MethodError('invalidArguments', 'action is an object with a type');
  const a = args.action;
  let action: ThreadAction;
  switch (a.type) {
    case 'mute':
    case 'unmute':
    case 'pin':
    case 'unpin':
    case 'cancelFollowUp':
    case 'merge':
      action = { type: a.type };
      break;
    case 'category':
      if (a.category !== 'primary' && a.category !== 'updates' && a.category !== 'promotions') throw new MethodError('invalidArguments', 'category is primary, updates or promotions');
      action = { type: 'category', category: a.category };
      break;
    case 'followUp': {
      const at = typeof a.at === 'string' ? Date.parse(a.at) : NaN;
      if (!(at > now())) throw new MethodError('invalidArguments', FUTURE);
      action = { type: 'followUp', at };
      break;
    }
    default:
      throw new MethodError('invalidArguments', 'type is pin, unpin, mute, unmute, category, followUp, cancelFollowUp or merge');
  }
  // Unknown or malformed ids are ignored, as in the web's list. A thread id names one thread for good, so an old
  // id whose row number was reused by a newer thread (another created time) is unknown too.
  const parsed = ids.map((i) => parseThreadId(resolveId(ctx, i))).filter((t): t is NonNullable<typeof t> => !!t);
  const rows = parsed.length
    ? all<{ id: number; created_at: number }>(`SELECT id, created_at FROM threads WHERE user_id = ? AND id IN ${IN_LIST}`, [ctx.user.id, listParam(parsed.map((t) => t.id))])
    : [];
  const threads = rows.filter((r) => parsed.some((t) => t.id === r.id && t.createdAt === r.created_at)).map((r) => r.id);
  return { accountId: ctx.accountId, changed: threads.length ? applyThreadAction(ctx.user.id, threads, action) : 0 };
});

/** Report a received message as phishing: the sender's mail in the conversation goes to Spam and admins are told. */
method('Email/reportPhishing', CAP.wren, async (args, ctx) => {
  const { id, row } = ownEmail(ctx, args);
  const m = get<{ id: number; thread_id: number; from_addr: string; from_name: string; subject: string; direction: string }>(
    'SELECT id, thread_id, from_addr, from_name, subject, direction FROM messages WHERE id = ? AND user_id = ?',
    [row.id, ctx.user.id],
  );
  if (!m) throw new MethodError('invalidArguments', 'No such email');
  if (m.direction !== 'in') throw new MethodError('invalidArguments', 'Only received mail can be reported');
  run(`UPDATE messages SET folder = 'spam', snoozed_until = NULL WHERE thread_id = ? AND user_id = ? AND direction = 'in' AND lower(from_addr) = lower(?)`, [m.thread_id, ctx.user.id, m.from_addr]);
  audit(ctx.user.id, 'mail.phishing_reported', m.from_addr, { subject: m.subject.slice(0, 200) });
  await raiseAlert({
    kind: 'phishing',
    key: `${ctx.user.id}:${m.id}`,
    severity: 'warn',
    title: `Phishing reported by ${ctx.user.email}`,
    detail: `From ${m.from_name ? `${m.from_name} <${m.from_addr}>` : m.from_addr}: “${m.subject.slice(0, 150) || '(no subject)'}”. Block the sender under Settings & policies → Spam if others got it too.`,
    link: '/admin/settings/spam',
  }).catch(() => {});
  return { accountId: ctx.accountId, emailId: id };
});

/** Block a sender and move their mail in the Inbox and Archive to Spam. */
method('Sender/block', CAP.wren, (args, ctx) => {
  if (typeof args.address !== 'string' || args.address.length < 3 || args.address.length > 254) throw new MethodError('invalidArguments', 'address is an email address or domain');
  const pattern = normalizeEmail(args.address);
  run('INSERT OR IGNORE INTO blocked_senders (user_id, pattern, created_at) VALUES (?, ?, ?)', [ctx.user.id, pattern, now()]);
  const moved = isEmail(pattern) ? run(`UPDATE messages SET folder = 'spam' WHERE user_id = ? AND from_addr = ? AND folder IN ('inbox','archive')`, [ctx.user.id, pattern]).changes : 0;
  return { accountId: ctx.accountId, address: pattern, moved };
});

/** Skip the rest of an undo-send wait. */
method('EmailSubmission/sendNow', CAP.wren, (args, ctx) => {
  if (!ctx.canSend) throw noSend();
  const { id, row } = ownEmail(ctx, args);
  if (!sendNow(ctx.user.id, row.id)) throw new MethodError('invalidArguments', 'This message is no longer waiting to send');
  void processQueue();
  return { accountId: ctx.accountId, emailId: id };
});

/** Try a send that failed again. */
method('EmailSubmission/retry', CAP.wren, (args, ctx) => {
  if (!ctx.canSend) throw noSend();
  const { id, row } = ownEmail(ctx, args);
  const job = get<{ id: number }>(`SELECT o.id FROM outbox o JOIN messages m ON m.id = o.message_id WHERE m.id = ? AND m.user_id = ? ORDER BY o.id DESC LIMIT 1`, [row.id, ctx.user.id]);
  if (!job || !retryOutbox(job.id)) throw new MethodError('invalidArguments', 'This message cannot be retried');
  return { accountId: ctx.accountId, emailId: id };
});

/** "Stop sharing now" for a message sent as a private link. */
method('PrivateLink/withdraw', CAP.wren, (args, ctx) => {
  if (!ctx.canSend) throw noSend();
  const { id, row } = ownEmail(ctx, args);
  if (!revokeLink(ctx.user.id, row.id)) throw new MethodError('invalidArguments', 'This private link has expired or was withdrawn');
  return { accountId: ctx.accountId, emailId: id };
});

// ── Saved replies ───────────────────────────────────────────────────────────

const REPLY_LIMIT = 200;
const utcDate = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const replyObject = (r: any) => ({ id: String(r.id), name: r.name, html: r.html, updated: utcDate(r.updated_at) });
const replyRows = (userId: number) => all<any>('SELECT * FROM saved_replies WHERE user_id = ? ORDER BY name COLLATE NOCASE, id', [userId]);
const replyState = (userId: number) => sha256(JSON.stringify(replyRows(userId).map(replyObject))).slice(0, 16);

method('SavedReply/get', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const wanted = getIds(args, ctx, true);
  const props = getProperties(args, ['name', 'html', 'updated']);
  const rows = replyRows(ctx.user.id).map(replyObject);
  const list = wanted ? rows.filter((r) => wanted.includes(r.id)) : rows;
  return {
    accountId: ctx.accountId,
    state: replyState(ctx.user.id),
    list: list.map((r) => pick(r, props)),
    notFound: wanted ? wanted.filter((id) => !rows.some((r) => r.id === id)) : [],
  };
});

method('SavedReply/set', CAP.wren, (args, ctx) => {
  personalOnly(ctx);
  const userId = ctx.user.id;
  const oldState = replyState(userId);
  if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) throw new MethodError('stateMismatch', 'The saved replies changed');
  const created: Record<string, unknown> = {};
  const updated: Record<string, null> = {};
  const destroyed: string[] = [];
  const notCreated: Record<string, SetError> = {};
  const notUpdated: Record<string, SetError> = {};
  const notDestroyed: Record<string, SetError> = {};
  const bad = (k: string, why: string) => new SetError('invalidProperties', why, { properties: [k] });
  /** Check name and html as the web does (a name of 1-80 characters, html of 1-100,000). */
  const fields = (patch: Record<string, unknown>, partial: boolean) => {
    const out: { name?: string; html?: string } = {};
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'name') {
        if (typeof v !== 'string' || !v.trim() || v.trim().length > 80) throw bad(k, 'name is 1 to 80 characters');
        out.name = v.trim();
      } else if (k === 'html') {
        if (typeof v !== 'string' || !v || v.length > 100_000) throw bad(k, 'html is 1 to 100,000 characters');
        out.html = v;
      } else throw bad(k, `Can’t set ${k}`);
    }
    if (!partial) for (const k of ['name', 'html'] as const) if (out[k] === undefined) throw bad(k, `${k} is required`);
    return out;
  };
  for (const [cid, patch] of Object.entries<unknown>(isObject(args.create) ? args.create : {})) {
    try {
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      const f = fields(patch, false);
      if ((get<{ c: number }>('SELECT COUNT(*) AS c FROM saved_replies WHERE user_id = ?', [userId])?.c ?? 0) >= REPLY_LIMIT) throw new SetError('overQuota', `You can keep up to ${REPLY_LIMIT} saved replies`);
      const id = insert('INSERT INTO saved_replies (user_id, name, html, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [userId, f.name, f.html, now(), now()]);
      created[cid] = replyObject(get('SELECT * FROM saved_replies WHERE id = ?', [id]));
      ctx.createdIds.set(cid, String(id));
    } catch (err) {
      notCreated[cid] = err instanceof SetError ? err : new SetError('invalidProperties', (err as Error).message);
    }
  }
  for (const [id, patch] of Object.entries<unknown>(isObject(args.update) ? args.update : {})) {
    try {
      if (!isObject(patch)) throw new SetError('invalidPatch', 'Not an object');
      const row = /^\d{1,15}$/.test(id) ? get<any>('SELECT * FROM saved_replies WHERE id = ? AND user_id = ?', [Number(id), userId]) : undefined;
      if (!row) throw new SetError('notFound', 'No such saved reply');
      const f = fields(patch, true);
      run('UPDATE saved_replies SET name = ?, html = ?, updated_at = ? WHERE id = ?', [f.name ?? row.name, f.html ?? row.html, now(), row.id]);
      updated[id] = null;
    } catch (err) {
      notUpdated[id] = err instanceof SetError ? err : new SetError('invalidProperties', (err as Error).message);
    }
  }
  for (const id of Array.isArray(args.destroy) ? (args.destroy as unknown[]) : []) {
    const key = String(id);
    if (/^\d{1,15}$/.test(key) && run('DELETE FROM saved_replies WHERE id = ? AND user_id = ?', [Number(key), userId]).changes) destroyed.push(key);
    else notDestroyed[key] = new SetError('notFound', 'No such saved reply');
  }
  return { accountId: ctx.accountId, oldState, newState: replyState(userId), created, updated, destroyed, notCreated, notUpdated, notDestroyed };
});
