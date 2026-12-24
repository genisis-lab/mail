import { Hono } from 'hono';
import { z } from 'zod';
import type { Context } from 'hono';
import { badRequest, forbidden, HttpError, notFound } from '../lib/http.js';
import { get } from '../db/index.js';
import { cancelSend, composeTemplate, deleteDraft, saveDraft, sendDraft, sendDirect, sendNow, storeUpload } from '../mail/send.js';
import { recurrenceSchema } from '../mail/recurrence.js';
import { processQueue } from '../mail/outbound.js';
import { personalOutbox } from '../mail/personal-outbox.js';
import { getMessage } from '../mail/threads.js';
import { body, intParam, type AppEnv } from '../http/context.js';

export const composeRoutes = new Hono<AppEnv>();

const addrInput = z.union([z.string().max(10_000), z.array(z.object({ address: z.string().max(254), name: z.string().max(200).optional() })).max(500)]);

const draftSchema = z.object({
  from: z.string().max(400).optional(),
  to: addrInput.optional(),
  cc: addrInput.optional(),
  bcc: addrInput.optional(),
  subject: z.string().max(998).optional(),
  html: z.string().max(5_000_000).optional(),
  /** A plain-text message (an encrypted or signed one): kept and sent exactly as written, with no HTML part. */
  text: z.string().max(5_000_000).optional(),
  pgpSign: z.boolean().optional(),
  attachments: z.array(z.number().int().positive()).max(100).optional(),
  replyToId: z.number().int().positive().nullable().optional(),
  forwardOfId: z.number().int().positive().nullable().optional(),
  followUpAt: z.number().int().positive().max(8640000000000000).nullable().optional(),
  // Send as a private link that stops working after a day, a week or a month.
  privateDays: z.union([z.literal(1), z.literal(7), z.literal(30)]).nullable().optional(),
});

async function draftResponse(userId: number, id: number) {
  const m = await getMessage(userId, id);
  return { id, threadId: m?.threadId, attachments: m?.attachments ?? [] };
}

composeRoutes.get('/outbox', (c) => {
  sendOptions(c);
  const before = c.req.query('before');
  if (before !== undefined && !/^[1-9]\d{0,14}$/.test(before)) throw badRequest('Invalid Outbox cursor');
  const { rows, next } = personalOutbox(c.get('user').id, before ? Number(before) : null);
  const items = rows.map(({ job, id, thread_id, sender, subject, status, error, nextAttempt, recurrence, canStop }) => ({
    job, id, threadId: thread_id, sender, subject, status, error, nextAttempt, recurrence, canStop: !!canStop,
  }));
  return c.json({ items, next });
});

composeRoutes.get('/template', async (c) => {
  const user = c.get('user');
  const id = Number(c.req.query('messageId'));
  const mode = c.req.query('mode') as 'reply' | 'replyAll' | 'forward';
  if (!id || !['reply', 'replyAll', 'forward'].includes(mode)) throw badRequest('messageId and mode are required');
  return c.json(await composeTemplate(user.id, id, mode));
});

composeRoutes.get('/drafts/:id', async (c) => {
  const user = c.get('user');
  const m = await getMessage(user.id, intParam(c, 'id'));
  if (!m || m.folder !== 'drafts') throw notFound('Draft not found');
  return c.json(m);
});

composeRoutes.post('/drafts', async (c) => {
  const user = c.get('user');
  const input = await body(c, draftSchema);
  const id = await saveDraft(user.id, input);
  return c.json(await draftResponse(user.id, id));
});

composeRoutes.put('/drafts/:id', async (c) => {
  const user = c.get('user');
  const input = await body(c, draftSchema);
  const id = await saveDraft(user.id, { ...input, id: intParam(c, 'id') });
  return c.json(await draftResponse(user.id, id));
});

composeRoutes.delete('/drafts/:id', (c) => {
  deleteDraft(c.get('user').id, intParam(c, 'id'));
  return c.json({ ok: true });
});

/** In a shared mailbox, members without send permission can read and draft but not send. */
function sendOptions(c: Context<AppEnv>) {
  const box = c.get('mailbox');
  if (box && !box.canSend) throw forbidden('You can read this shared mailbox, but not send from it');
  return { sentBy: c.get('actor')?.id ?? c.get('user').id };
}

composeRoutes.post('/drafts/:id/send', async (c) => {
  const user = c.get('user');
  const opts = sendOptions(c);
  const { sendAt, recurrence, confirmTeamReply } = await body(c, z.object({ recurrence: recurrenceSchema.nullish(), confirmTeamReply: z.boolean().optional(), sendAt: z.number().int().nullable().optional() }));
  const res = await sendDraft(user.id, intParam(c, 'id'), { sendAt: sendAt ?? null, recurrence, confirmTeamReply, ...opts });
  return c.json(res);
});

// Concurrent retries can arrive while the original request is saving a draft or writing the raw file.
// Coalesce them until the database receipt is committed. The map holds no message content.
type SendResult = Awaited<ReturnType<typeof sendDraft>> | { error: string; code: string; draftId: number };
const pendingSends = new Map<string, Promise<SendResult>>();

/** Save + send in one call. */
composeRoutes.post('/send', async (c) => {
  const user = c.get('user');
  const opts = sendOptions(c);
  const input = await body(c, draftSchema.extend({
    recurrence: recurrenceSchema.nullish(),
    confirmTeamReply: z.boolean().optional(),
    clientSendId: z.string().min(12).max(80).optional(),
    draftId: z.number().int().positive().nullable().optional(),
    sendAt: z.number().int().nullable().optional(),
  }));
  const clientSendId = input.clientSendId ? `${opts.sentBy}:${input.clientSendId}` : undefined;
  // Check before saving so reconnecting can't recreate a message the sender already withdrew.
  if (clientSendId) {
    const prior = get<{ id: number | null; status: string; sendAt: number | null }>(
      `SELECT o.message_id AS id, COALESCE(o.status, r.final_status) AS status, o.next_attempt_at AS sendAt
        FROM send_receipts r LEFT JOIN outbox o ON o.id = r.outbox_id
        WHERE r.user_id = ? AND r.client_send_id = ?`,
      [user.id, clientSendId],
    );
    if (prior) return c.json({ ...prior, undoUntil: null, alreadyQueued: true });
  }
  const submit = async (): Promise<SendResult> => {
    const id = await saveDraft(user.id, { ...input, id: input.draftId ?? null });
    try {
      return await sendDraft(user.id, id, { clientSendId, recurrence: input.recurrence, sendAt: input.sendAt ?? null, confirmTeamReply: input.confirmTeamReply, ...opts });
    } catch (error) {
      if (error instanceof HttpError && error.code === 'team_reply') return { error: error.message, code: error.code, draftId: id };
      throw error;
    }
  };
  const key = clientSendId && `${user.id}:${clientSendId}`;
  const request = (key && pendingSends.get(key)) || submit();
  if (key) pendingSends.set(key, request);
  try {
    const result = await request;
    return 'error' in result ? c.json(result, 409) : c.json(result);
  } finally {
    if (key && pendingSends.get(key) === request) pendingSends.delete(key);
  }
});

/** Undo send / cancel a scheduled send: the message becomes a draft again. */
composeRoutes.post('/messages/:id/cancel', async (c) => {
  sendOptions(c);
  const user = c.get('user');
  const id = intParam(c, 'id');
  const expected = c.req.query('job');
  if (expected !== undefined && !get(
    "SELECT 1 FROM outbox WHERE id = ? AND message_id = ? AND user_id = ? AND status = 'queued'",
    [Number(expected) || 0, id, user.id],
  )) throw badRequest('This send is no longer queued. Refresh Outbox.');
  if (!(await cancelSend(user.id, id))) throw badRequest('Too late — the message has already been sent');
  return c.json({ draftId: id });
});

/** Send now: skip the rest of the undo-send wait. */
composeRoutes.post('/messages/:id/send-now', (c) => {
  sendOptions(c);
  if (!sendNow(c.get('user').id, intParam(c, 'id'))) throw badRequest('This message is no longer waiting to send');
  void processQueue();
  return c.json({ ok: true });
});

composeRoutes.post('/uploads', async (c) => {
  const user = c.get('user');
  const form = await c.req.formData();
  const out = [];
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') continue;
    const file = value as File;
    out.push(
      await storeUpload(user.id, {
        filename: file.name || 'file',
        contentType: file.type || 'application/octet-stream',
        content: Buffer.from(await file.arrayBuffer()),
        inline: key === 'inline',
        contentId: key === 'inline' ? `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@inline` : null,
      }),
    );
  }
  if (!out.length) throw badRequest('No files uploaded');
  return c.json({ attachments: out });
});

// ── Public HTTP API (Authorization: Bearer wren_…) ──────────────────────────

export const apiV1Routes = new Hono<AppEnv>();

apiV1Routes.post('/send', async (c) => {
  const user = c.get('user');
  const input = await body(
    c,
    z.object({
      from: z.string().max(400).optional(),
      to: addrInput,
      cc: addrInput.optional(),
      bcc: addrInput.optional(),
      subject: z.string().max(998),
      html: z.string().max(5_000_000).optional(),
      text: z.string().max(5_000_000).optional(),
    }),
  );
  if (!input.html && !input.text) throw badRequest('Provide html or text');
  const res = await sendDirect(user.id, input);
  return c.json({ id: res.id, status: 'queued' }, 202);
});

apiV1Routes.get('/messages/:id', (c) => {
  const user = c.get('user');
  const m = get<any>('SELECT id, status, last_error, sent_at, provider_message_id, subject FROM messages WHERE id = ? AND user_id = ?', [intParam(c, 'id'), user.id]);
  if (!m) throw notFound();
  return c.json({ id: m.id, subject: m.subject, status: m.status, error: m.last_error, sentAt: m.sent_at, providerMessageId: m.provider_message_id });
});

apiV1Routes.get('/me', (c) => {
  const user = c.get('user');
  return c.json({ email: user.email, name: user.name });
});
