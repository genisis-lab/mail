/** Packages from shipping mail and the senders of list mail, for the web's pages and JMAP. */
import type { PackageItem, Subscription } from '../../shared/types.js';
import { all, IN_LIST, listParam, now } from '../db/index.js';
import { listPackages, parcelRows } from '../mail/parcel.js';
import { proxiedImage } from './image-proxy.js';

/** Packages from shipping mail: on their way, and delivered in the last 60 days. */
export function recentPackages(userId: number): PackageItem[] {
  const since = now() - 60 * 86_400_000;
  return listPackages(parcelRows(userId))
    .filter((p) => p.statusAt > since || (p.eta !== null && p.eta > since))
    .map((p) => ({ ...p, imageUrl: proxiedImage(p.image) }));
}

/**
 * Manage subscriptions (like Gmail's): senders of list mail with an unsubscribe
 * link in the last six months, busiest first.
 */
export function listSubscriptions(userId: number): Subscription[] {
  const t = now();
  const rows = all<{ sender: string; recent: number; total: number; last_at: number; message_id: number; unsubscribed_at: number | null }>(
    `SELECT lower(m.from_addr) AS sender, SUM(m.date > ?) AS recent, COUNT(*) AS total, MAX(m.date) AS last_at, MAX(m.id) AS message_id,
            (SELECT us.created_at FROM unsubscribes us WHERE us.user_id = m.user_id AND us.sender = lower(m.from_addr)) AS unsubscribed_at
       FROM messages m
      WHERE m.user_id = ? AND m.direction = 'in' AND COALESCE(m.list_unsubscribe, '') <> '' AND m.date > ? AND m.folder NOT IN ('spam','trash','drafts')
      GROUP BY lower(m.from_addr)
      ORDER BY recent DESC, total DESC, last_at DESC
      LIMIT 300`,
    [t - 30 * 86_400_000, userId, t - 182 * 86_400_000],
  );
  const names = new Map(
    rows.length
      ? all<{ id: number; from_name: string }>(`SELECT id, from_name FROM messages WHERE id IN ${IN_LIST}`, [listParam(rows.map((r) => r.message_id))]).map((r) => [r.id, r.from_name])
      : [],
  );
  return rows.map((r) => ({
    sender: r.sender,
    name: names.get(r.message_id) || r.sender,
    recent: r.recent,
    total: r.total,
    lastAt: r.last_at,
    messageId: r.message_id,
    unsubscribedAt: r.unsubscribed_at,
  }));
}
