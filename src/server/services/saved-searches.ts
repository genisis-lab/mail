/** The person's saved searches, for the web's /api/me/saved-searches and JMAP's SavedSearch. */
import { z } from 'zod';
import { all, get, insert, now, run } from '../db/index.js';
import { badRequest, conflict, notFound } from '../lib/http.js';

export const searchSchema = z.object({ name: z.string().trim().min(1).max(60), query: z.string().trim().min(1).max(500) });
export const searchPatchSchema = searchSchema.partial().extend({ position: z.number().int().min(0).max(1000).optional() });
export const SEARCH_LIMIT = 50;

export const searchDto = (r: any) => ({ id: r.id as number, name: r.name as string, query: r.query as string, position: r.position as number });

export const listSearches = (userId: number) => all<any>('SELECT * FROM saved_searches WHERE user_id = ? ORDER BY position, id', [userId]).map(searchDto);

export function createSearch(userId: number, input: z.infer<typeof searchSchema>) {
  const count = get<{ c: number; p: number | null }>('SELECT COUNT(*) AS c, MAX(position) AS p FROM saved_searches WHERE user_id = ?', [userId]);
  if ((count?.c ?? 0) >= SEARCH_LIMIT) throw badRequest(`You can keep up to ${SEARCH_LIMIT} saved searches`, 'over_quota');
  if (get('SELECT 1 FROM saved_searches WHERE user_id = ? AND query = ?', [userId, input.query])) throw conflict('This search is already saved');
  const id = insert('INSERT INTO saved_searches (user_id, name, query, position, created_at) VALUES (?, ?, ?, ?, ?)', [userId, input.name, input.query, (count?.p ?? -1) + 1, now()]);
  return searchDto(get('SELECT * FROM saved_searches WHERE id = ?', [id]));
}

export function updateSearch(userId: number, id: number, input: z.infer<typeof searchPatchSchema>) {
  const row = get<any>('SELECT * FROM saved_searches WHERE id = ? AND user_id = ?', [id, userId]);
  if (!row) throw notFound();
  run('UPDATE saved_searches SET name = ?, query = ?, position = ? WHERE id = ?', [input.name ?? row.name, input.query ?? row.query, input.position ?? row.position, id]);
  return searchDto(get('SELECT * FROM saved_searches WHERE id = ?', [id]));
}

export function deleteSearch(userId: number, id: number) {
  if (!run('DELETE FROM saved_searches WHERE id = ? AND user_id = ?', [id, userId]).changes) throw notFound();
}
