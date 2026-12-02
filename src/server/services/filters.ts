/** Filters and blocked senders: the rules the web (/api/filters, /api/blocked) and Wren's JMAP methods share. */
import { z } from 'zod';
import { all, get, insert, now, run } from '../db/index.js';
import { badRequest, notFound } from '../lib/http.js';
import { isEmail } from '../lib/addr.js';

export const filterSchema = z.object({
  name: z.string().max(100).default(''),
  enabled: z.boolean().default(true),
  criteria: z.object({
    from: z.string().max(500).optional(),
    to: z.string().max(500).optional(),
    subject: z.string().max(500).optional(),
    hasWords: z.string().max(500).optional(),
    doesNotHave: z.string().max(500).optional(),
    hasAttachment: z.boolean().optional(),
  }),
  actions: z.object({
    skipInbox: z.boolean().optional(),
    markRead: z.boolean().optional(),
    star: z.boolean().optional(),
    important: z.boolean().optional(),
    labelId: z.number().int().nullable().optional(),
    forwardTo: z.string().max(254).optional(),
    trash: z.boolean().optional(),
    neverSpam: z.boolean().optional(),
    alwaysSpam: z.boolean().optional(),
  }),
});

export function validateFilter(userId: number, f: z.infer<typeof filterSchema>) {
  const c = f.criteria;
  if (!c.from && !c.to && !c.subject && !c.hasWords && !c.doesNotHave && !c.hasAttachment) throw badRequest('Add at least one condition');
  if (f.actions.forwardTo && !isEmail(f.actions.forwardTo)) throw badRequest('Invalid forwarding address');
  if (f.actions.labelId && !get('SELECT 1 FROM labels WHERE id = ? AND user_id = ?', [f.actions.labelId, userId])) throw badRequest('Unknown label');
}

export type FilterInput = z.infer<typeof filterSchema>;

export const listFilters = (userId: number) =>
  all<any>('SELECT * FROM filters WHERE user_id = ? ORDER BY position, id', [userId]).map((r) => ({
    id: r.id as number,
    name: r.name as string,
    enabled: !!r.enabled,
    criteria: JSON.parse(r.criteria) as FilterInput['criteria'],
    actions: JSON.parse(r.actions) as FilterInput['actions'],
  }));

export function createFilter(userId: number, f: FilterInput): number {
  validateFilter(userId, f);
  return insert('INSERT INTO filters (user_id, name, criteria, actions, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)', [userId, f.name, JSON.stringify(f.criteria), JSON.stringify(f.actions), f.enabled ? 1 : 0, now()]);
}

export function updateFilter(userId: number, id: number, f: FilterInput) {
  validateFilter(userId, f);
  const r = run('UPDATE filters SET name = ?, criteria = ?, actions = ?, enabled = ? WHERE id = ? AND user_id = ?', [f.name, JSON.stringify(f.criteria), JSON.stringify(f.actions), f.enabled ? 1 : 0, id, userId]);
  if (!r.changes) throw notFound();
}

export function deleteFilter(userId: number, id: number) {
  if (!run('DELETE FROM filters WHERE id = ? AND user_id = ?', [id, userId]).changes) throw notFound();
}

export const blockedSchema = z.object({ pattern: z.string().min(2).max(254) });

export const listBlocked = (userId: number) => all<{ id: number; pattern: string; created_at: number }>('SELECT id, pattern, created_at FROM blocked_senders WHERE user_id = ? ORDER BY created_at DESC', [userId]);

export function addBlocked(userId: number, pattern: string) {
  run('INSERT OR IGNORE INTO blocked_senders (user_id, pattern, created_at) VALUES (?, ?, ?)', [userId, pattern.trim().toLowerCase(), now()]);
}

export const removeBlocked = (userId: number, id: number) => run('DELETE FROM blocked_senders WHERE id = ? AND user_id = ?', [id, userId]).changes > 0;
