import { all, get, getMeta, now, run, setMeta } from './db/index.js';
import { logger } from './lib/log.js';
import { getSettings } from './settings.js';
import { blobEncryptionDue, collectGarbage, continueBlobEncryption } from './mail/blobs.js';
import { advanceRecurring } from './mail/send.js';
import { NOT_HELD, processQueue } from './mail/outbound.js';
import { NOT_ON_HOLD, purgeMessages } from './mail/store.js';
import { pruneLinks } from './mail/private.js';
import { dueFollowUps, wakeSnoozed } from './mail/threads.js';
import { continueSearchRebuild, searchRebuildPending } from './services/backup.js';
import { pruneTokens } from './services/tokens.js';
import { pruneUnlocks } from './services/admin-unlock.js';
import { pruneSignIns } from './services/sign-ins.js';
import { runAlertChecks } from './services/alerts.js';
import { checkSendGuard } from './services/send-guard.js';
import { autoCheckDomains } from './services/dns.js';
import { jobsDueAt, runJobs } from './services/jobs.js';
import { pruneJobs } from './services/mail-import.js';
import { nextBackupAt, runBackups } from './services/auto-backup.js';
import { continueParcelBackfill, parcelBackfillPending } from './mail/parcel.js';
import { pruneChanges } from './jmap/changes.js';
import { pruneSubscriptions } from './jmap/push.js';
import { pruneDmarcReports } from './mail/dmarc.js';

const log = logger('jobs');
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
// Persisted, because a Durable Object loses its memory whenever it is evicted.
const lastRun = (job: string) => Number(getMeta(`last_${job}`) ?? 0);

/** Empty trash/spam past retention (except mailboxes on legal hold) and drop expired sessions and old logs. */
export function runMaintenance() {
  const s = getSettings();
  const ts = now();
  const trash = all<{ id: number }>(`SELECT id FROM messages WHERE folder = 'trash' AND COALESCE(trashed_at, date) < ? AND ${NOT_ON_HOLD}`, [ts - s['retention.trashDays'] * DAY]);
  const spam = all<{ id: number }>(`SELECT id FROM messages WHERE folder = 'spam' AND date < ? AND ${NOT_ON_HOLD}`, [ts - s['retention.spamDays'] * DAY]);
  purgeMessages([...trash, ...spam].map((r) => r.id));
  run('DELETE FROM sessions WHERE expires_at < ?', [ts]);
  run('DELETE FROM login_attempts WHERE reset_at < ?', [ts]);
  run('DELETE FROM inbound_log WHERE created_at < ?', [ts - 90 * DAY]);
  run('DELETE FROM delivery_log WHERE created_at < ?', [ts - 90 * DAY]);
  run(`DELETE FROM outbox WHERE status IN ('sent','cancelled') AND updated_at < ?`, [ts - 30 * DAY]);
  run('DELETE FROM send_receipts WHERE removed_at < ?', [ts - 30 * DAY]);
  run('DELETE FROM attachments WHERE message_id IS NULL AND created_at < ?', [ts - DAY]);
  run('DELETE FROM autoreply_log WHERE sent_at < ?', [ts - 30 * DAY]);
  pruneTokens();
  pruneUnlocks(ts);
  pruneSignIns(ts);
  pruneLinks();
  run('DELETE FROM roundtrip_tests WHERE sent_at < ?', [ts - 30 * DAY]);
  pruneChanges();
  pruneSubscriptions();
  pruneDmarcReports(ts);
  if (trash.length || spam.length) log.info(`Retention: purged ${trash.length} trash and ${spam.length} spam messages`);
}

/**
 * Run whatever background work is due: the outbound queue, snooze wake-ups,
 * hourly maintenance, encrypting old blobs and daily blob GC. Called by the
 * Durable Object alarm on Workers.
 */
export async function runDueWork(opts: { gc?: boolean } = {}) {
  await processQueue();
  await advanceRecurring().catch((err) => log.warn('Scheduling the next repeat failed', err));
  wakeSnoozed();
  dueFollowUps();
  continueSearchRebuild();
  await continueParcelBackfill().catch((err) => log.warn('Package backfill failed', err));
  await continueBlobEncryption().catch((err) => log.warn('Encrypting stored files failed', err));
  const ts = now();
  if (ts - lastRun('maintenance') > HOUR) {
    setMeta('last_maintenance', ts);
    runMaintenance();
    await pruneJobs().catch((err) => log.warn('Pruning jobs failed', err));
  }
  if (ts - lastRun('alerts') > 10 * 60_000) {
    setMeta('last_alerts', ts);
    await runAlertChecks().catch((err) => log.warn('Alert checks failed', err));
    await checkSendGuard().catch((err) => log.warn('Sending guard check failed', err));
  }
  if (ts - lastRun('dns') > HOUR) {
    setMeta('last_dns', ts);
    await autoCheckDomains().catch((err) => log.warn('DNS checks failed', err));
  }
  await runJobs().catch((err) => log.warn('Background jobs failed', err));
  await runBackups(ts).catch((err) => log.warn('Backups failed', err));
  if (opts.gc !== false && ts - lastRun('gc') > DAY) {
    setMeta('last_gc', ts);
    const r = await collectGarbage();
    if (r.removed) log.info(`Blob GC removed ${r.removed} objects (${r.bytes} bytes)`);
  }
}

/** When background work should next run (used to schedule Workers alarms). */
export function nextWakeAt(): number {
  const ts = now();
  const queue = get<{ t: number | null }>(`SELECT MIN(next_attempt_at) AS t FROM outbox WHERE status = 'queued' AND ${NOT_HELD}`)?.t ?? Infinity;
  const repeat = get("SELECT 1 FROM messages WHERE status = 'sent' AND recurrence IS NOT NULL LIMIT 1") ? ts : Infinity;
  const snooze = get<{ t: number | null }>(`SELECT MIN(snoozed_until) AS t FROM messages WHERE snoozed_until IS NOT NULL`)?.t ?? Infinity;
  const followUp = get<{ t: number | null }>(`SELECT MIN(follow_up_at) AS t FROM threads WHERE follow_up_at IS NOT NULL`)?.t ?? Infinity;
  const maintenance = (lastRun('maintenance') || ts) + HOUR;
  const rebuild = searchRebuildPending() || parcelBackfillPending() || blobEncryptionDue() ? ts : Infinity;
  const alerts = (lastRun('alerts') || ts) + 10 * 60_000;
  return Math.max(ts + 500, Math.min(queue, repeat, snooze, followUp, maintenance, rebuild, alerts, jobsDueAt(), nextBackupAt(ts)));
}
