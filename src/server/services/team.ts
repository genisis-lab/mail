import { z } from 'zod';
import { all, get, now, run, tx } from '../db/index.js';
import { badRequest, forbidden, HttpError, notFound } from '../lib/http.js';

// Both list APIs use alias t for the conversation.
export const TEAM_LABEL = `CASE WHEN t.resolved THEN 'Resolved' WHEN t.assigned_to IS NOT NULL THEN
  (SELECT COALESCE(NULLIF(u.name, ''), u.email) FROM users u JOIN mailbox_members mm ON mm.user_id = u.id
   WHERE mm.mailbox_id = t.user_id AND u.id = t.assigned_to AND u.status = 'active') END`;

export const teamChange = z.discriminatedUnion('type', [
  z.object({ type: z.literal('assign'), memberId: z.number().int().positive().nullable() }),
  z.object({ type: z.literal('resolve'), resolved: z.boolean() }),
  z.object({ type: z.literal('note'), text: z.string().trim().min(1).max(2000) }),
]);

/** Only the mailbox's active members, on the web or in a mail app. No note is mail. */
export function teamThread(box: number, actor: number, thread: number, change?: z.infer<typeof teamChange>, createdAt?: number) {
  return tx(() => {
    const members = all<{ id: number; name: string; email: string }>(
      `SELECT u.id, u.name, u.email FROM mailbox_members mm JOIN users u ON u.id = mm.user_id
        JOIN users b ON b.id = mm.mailbox_id WHERE b.id = ? AND b.kind = 'shared' AND b.status = 'active'
        AND u.kind = 'person' AND u.status = 'active' ORDER BY u.name, u.email`, [box],
    );
    if (!members.some((m) => m.id === actor)) throw forbidden('Only members of a shared mailbox can use this');
    const row = get<{ assigned_to: number | null; resolved: number; created_at: number }>(
      'SELECT assigned_to, resolved, created_at FROM threads WHERE user_id = ? AND id = ?', [box, thread],
    );
    if (!row || (createdAt !== undefined && row.created_at !== createdAt)) throw notFound('Conversation not found');
    switch (change?.type) {
      case 'assign':
        if (change.memberId !== null && !members.some((m) => m.id === change.memberId)) throw badRequest('Choose a member of this mailbox');
        row.assigned_to = change.memberId;
        run('UPDATE threads SET assigned_to = ? WHERE id = ?', [row.assigned_to, thread]);
        break;
      case 'resolve':
        row.resolved = Number(change.resolved);
        run('UPDATE threads SET resolved = ? WHERE id = ?', [row.resolved, thread]);
        break;
      case 'note':
        run('INSERT INTO thread_notes (thread_id, author_id, text, created_at) VALUES (?, ?, ?, ?)', [thread, actor, change.text, now()]);
        break;
    }
    const notes = all<{ id: number; author: string; text: string; createdAt: number }>(
      `SELECT n.id, COALESCE(NULLIF(u.name,''), u.email, 'Former teammate') AS author, n.text, n.created_at AS createdAt
        FROM thread_notes n LEFT JOIN users u ON u.id = n.author_id WHERE n.thread_id = ? ORDER BY n.id DESC LIMIT 51`, [thread],
    );
    return {
      members, me: actor, assignedTo: members.find((m) => m.id === row.assigned_to)?.id ?? null, resolved: !!row.resolved,
      notes: notes.slice(0, 50).reverse(), olderNotes: notes.length > 50,
    };
  });
}

/** Called inside the final queue transaction to catch concurrent replies, even from offline queues. */
export function checkTeamReply(box: number, actor: number, thread: number, parent: string) {
  const previous = get<{ author: string; status: string }>(
    `SELECT COALESCE(NULLIF(u.name,''), u.email, 'A teammate') AS author, m.status
      FROM messages m LEFT JOIN users u ON u.id = m.sent_by
      WHERE m.user_id = ? AND m.thread_id = ? AND m.direction = 'out' AND m.in_reply_to = ?
      AND m.status IN ('queued','sending','sent') AND m.sent_by IS NOT NULL AND m.sent_by NOT IN (?, ?)
      ORDER BY m.date DESC, m.id DESC LIMIT 1`,
    [box, thread, parent, actor, box],
  );
  if (previous) {
    const action = previous.status === 'sent' ? 'already replied to this message' : 'has a reply on the way';
    throw new HttpError(409, `${previous.author} ${action}. Your reply is saved in Drafts.`, 'team_reply');
  }
}
