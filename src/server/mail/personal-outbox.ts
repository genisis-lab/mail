import { all } from '../db/index.js';

interface Pending {
  job: number;
  id: number;
  thread_id: number;
  created_at: number;
  threadCreated: number;
  jmap_rev: number;
  subject: string;
  sender: string;
  status: 'queued' | 'sending' | 'failed';
  nextAttempt: number;
  error: string | null;
  canStop: number;
  recurrence: string | null;
}

/** Only the current send for each outgoing message. Excludes provider tests, forwards,
 * notifications and other administrative jobs. Keyset pagination tolerates deliveries
 * finishing between requests. */
export function personalOutbox(userId: number, before: number | null) {
  const rows = all<Pending>(
    `SELECT o.id AS job, m.id, m.thread_id, m.created_at, m.jmap_rev, t.created_at AS threadCreated,
            m.subject, json_extract(m.recurrence, '$.frequency') AS recurrence, o.mail_from AS sender, o.status, o.next_attempt_at AS nextAttempt,
            substr(o.last_error, 1, 500) AS error,
            (o.status = 'queued' AND m.folder = 'sent' AND m.status = 'queued'
              AND NOT EXISTS (SELECT 1 FROM private_links p WHERE p.message_id = m.id AND p.token_hash IS NOT NULL)) AS canStop
       FROM outbox o JOIN messages m ON m.id = o.message_id AND m.user_id = o.user_id
       JOIN threads t ON t.id = m.thread_id
      WHERE o.user_id = ? AND o.kind IN ('user','api') AND o.status IN ('queued','sending','failed')
        AND o.id < ? AND m.folder NOT IN ('drafts','trash','spam')
        AND NOT EXISTS (SELECT 1 FROM outbox newer WHERE newer.message_id = m.id AND newer.id > o.id)
      ORDER BY o.id DESC LIMIT 51`,
    [userId, before ?? Number.MAX_SAFE_INTEGER],
  );
  const next = rows.length > 50 ? rows[49].job : null;
  return { rows: rows.slice(0, 50), next };
}
