/**
 * Messages waiting on this browser. Only a successful write lets compose close.
 * Attachments already live on the server and the payload is sealed before storage.
 */
import type { AttachmentInfo } from '../../shared/types';
import { ApiError, apiFor } from './api';

const KEY = 'wren:outbox';

export interface QueuedSend {
  id: string;
  userId: number;
  mailbox: number | null;
  subject: string;
  payload: Record<string, unknown>;
  queuedAt: number;
  files?: AttachmentInfo[];
  /** A local copy kept safe while its sender edits it. Never automatically submitted. */
  paused?: boolean;
}

export function readOutbox(): QueuedSend[] | null {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(list) && list.every((q) => typeof q?.id === 'string' && typeof q?.subject === 'string' && q.payload && typeof q.payload === 'object' && !Array.isArray(q.payload) && typeof q.userId === 'number') ? list : null;
  } catch {
    // A corrupt or inaccessible queue must not be overwritten with an empty one.
    return null;
  }
}

function write(list: QueuedSend[]): boolean {
  try {
    if (list.length) localStorage.setItem(KEY, JSON.stringify(list));
    else localStorage.removeItem(KEY);
  } catch {
    return false;
  }
  window.dispatchEvent(new CustomEvent(KEY));
  return true;
}

export function queuedSends(): QueuedSend[] {
  return readOutbox() ?? [];
}

export function isNetworkError(err: unknown): boolean {
  return !(err instanceof ApiError) && (err instanceof TypeError || !navigator.onLine);
}

export function newSendId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function queueSend(item: Omit<QueuedSend, 'id' | 'queuedAt'>, replacing?: string): boolean {
  const list = readOutbox();
  if (!list) return false;
  const id = newSendId();
  const keep = list.filter((q) => !(q.id === replacing && q.paused && q.userId === item.userId));
  return write([...keep, { ...item, id, queuedAt: Date.now() }]);
}

export function clearOutbox(userId?: number) {
  const list = readOutbox();
  if (list) write(userId === undefined ? [] : list.filter((q) => q.userId !== userId));
}

/** Serialize editing, cancellation and automatic sending of the same item across tabs. */
const busy = new Set<string>();
async function withItem(id: string, fn: (item: QueuedSend) => Promise<boolean>): Promise<boolean> {
  const act = async () => {
    if (busy.has(id)) return false;
    const item = readOutbox()?.find((q) => q.id === id);
    if (!item) return false;
    busy.add(id);
    try {
      return await fn(item);
    } finally {
      busy.delete(id);
    }
  };
  return navigator.locks ? navigator.locks.request(KEY + id, { ifAvailable: true }, (lock) => lock ? act() : false) : act();
}

function remove(id: string): boolean {
  const list = readOutbox();
  return !!list && write(list.filter((q) => q.id !== id));
}

export function savePaused(id: string, payload: Record<string, unknown>, files: AttachmentInfo[]): boolean {
  const list = readOutbox();
  if (!list?.some((q) => q.id === id && q.paused)) return false;
  return write(list.map((q) => q.id !== id ? q : {
    ...q, subject: String(payload.subject ?? ''), files, payload: { ...payload, draftId: q.payload.draftId },
  }));
}

export function clearPaused(id: string) {
  if (readOutbox()?.some((q) => q.id === id && q.paused)) remove(id);
}

export function stopLocal(id: string, edit: boolean) {
  return withItem(id, async () => {
    if (!edit) return remove(id);
    const list = readOutbox();
    return !!list && write(list.map((q) => q.id === id ? { ...q, paused: true } : q));
  });
}

type Notify = (msg: string, error?: boolean) => void;

/** A retry after a lost response uses the same clientSendId as the original send.
 * Even if the storage device fails when removing it, the server won't submit it twice. */
export async function flushOutbox(userId: number, notify: Notify, only?: string): Promise<void> {
  if (!navigator.onLine) return;
  for (const q of queuedSends()) {
    if (q.userId !== userId || q.paused || (only && only !== q.id)) continue;
    const proceed = await withItem(q.id, async (item) => {
      if (item.paused || item.userId !== userId) return true;
      const api = apiFor(item.mailbox, item.userId);
      const subject = item.subject || '(no subject)';
      let notice: string;
      let failed = false;
      try {
        const result = await api.post<{ status?: string }>('/api/compose/send', { clientSendId: item.id, ...item.payload });
        failed = result.status === 'failed';
        notice = failed ? `Couldn’t send “${subject}”. Check Outbox.`
          : result.status === 'cancelled' ? `Sending “${subject}” was cancelled.` : `Submitted “${subject}”`;
      } catch (err) {
        if (isNetworkError(err) || (err instanceof ApiError && err.status === 401)) return false;
        if (!(err instanceof ApiError && err.code === 'team_reply')) {
          const { sendAt: _at, draftId, ...draft } = item.payload;
          try {
            if (draftId) await api.put(`/api/compose/drafts/${draftId}`, draft);
            else await api.post('/api/compose/drafts', draft);
          } catch {
            notify(`Couldn’t save “${subject}” to Drafts. It’s still in Outbox.`, true);
            return true;
          }
        }
        failed = true;
        notice = `Couldn’t send “${subject}”: ${(err as Error).message}. It’s in Drafts.`;
      }
      if (!remove(item.id)) {
        notify('Couldn’t update the local Outbox. Check Sent and Drafts before retrying.', true);
        return false;
      }
      notify(notice, failed);
      return true;
    });
    if (!proceed && !navigator.onLine) break;
  }
}
