import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { AlarmClock, CalendarClock, ChevronDown, FileText, Lock, LockKeyhole, Maximize2, Minimize2, Minus, Paperclip, Signature, Trash2, Type, X, Loader2, Image as ImageIcon } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import type { Addr, AttachmentInfo, MessageDetail, UserPrefs } from '../../shared/types';
import { ApiError, apiFor, getApiMailbox } from '../lib/api';
import { mentionsAttachment, ownText } from '../lib/attachment-check';
import { clearPaused, isNetworkError, newSendId, queueSend, savePaused } from '../lib/outbox';
import { fileSize, longDate } from '../lib/format';
import { sanitizeEditorHtml } from '../lib/sanitize';
import { PHONE_COMPOSE, useMediaQuery } from '../lib/media';
import { useMailboxes } from '../lib/mailbox';
import { useSession } from '../lib/session';
import { cleartextOf, decryptText, encryptFile, encryptText, isPgpMessage, plainText, plainToHtml, publicKeyOf, resealFile, signText, storedKey, unsealFile, usableKeys } from '../lib/pgp';
import { bytesOf, lookupKeys, useKeyLookup, useUnlock } from './Pgp';
import { RecipientInput } from './RecipientInput';
import { RichEditor, type RichEditorHandle } from './RichEditor';
import { useToast } from './toast';
import { Button, cx, IconButton, Input, Menu, Modal, Select } from './ui';

export interface ComposeInit {
  /** A local message stopped for editing. Keep a recoverable copy until saved or sent. */
  localId?: string;
  draftId?: number | null;
  from?: string;
  to?: Addr[];
  cc?: Addr[];
  bcc?: Addr[];
  subject?: string;
  html?: string;
  /** Plain text to start a new message with (shared from another app, or a mailto: link's body), above the signature. */
  text?: string;
  attachments?: AttachmentInfo[];
  replyToId?: number | null;
  forwardOfId?: number | null;
  threadId?: number | null;
  /** The shared mailbox this message is written in (null: the person's own). */
  mailbox?: number | null;
  /** Send as a private link that stops working after this many days (null: a normal message). */
  privateDays?: number | null;
  followUpAt?: number | null;
  /** Start with PGP encryption on (a reply to encrypted mail). */
  encrypt?: boolean;
  /** Start with PGP signing on. */
  sign?: boolean;
  /** A draft saved encrypted: its body, locked until it's decrypted here. */
  encryptedBody?: string;
}

interface Window_ extends ComposeInit {
  key: number;
  minimized: boolean;
  maximized: boolean;
}

interface ComposeApi {
  open: (init?: ComposeInit) => void;
  openDraft: (draftId: number) => Promise<void>;
  openTemplate: (messageId: number, mode: 'reply' | 'replyAll' | 'forward') => Promise<ComposeInit>;
}

const ComposeCtx = createContext<ComposeApi | null>(null);

export function useCompose() {
  const v = useContext(ComposeCtx);
  if (!v) throw new Error('useCompose outside provider');
  return v;
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function signatureHtml(sig: string): string {
  if (!sig.trim()) return '';
  const body = /<[a-z][\s\S]*>/i.test(sig) ? sig : escapeHtml(sig).replace(/\n/g, '<br>');
  return `<div class="wren-signature"><br>-- <br>${body}</div>`;
}

/** The signature for a From address: its own, or the default one. */
export function signatureFor(prefs: Pick<UserPrefs, 'signature' | 'signatures'>, address: string | undefined): string {
  const own = address ? prefs.signatures?.[address.toLowerCase()] : undefined;
  return own !== undefined && own.trim() ? own : prefs.signature;
}

/** Replace the signature block in a message body (or add one before the quoted text). */
export function swapSignature(html: string, sig: string): string {
  const doc = document.createElement('div');
  doc.innerHTML = sanitizeEditorHtml(html);
  const current = doc.querySelector('.wren-signature');
  const next = sanitizeEditorHtml(signatureHtml(sig));
  if (current) {
    if (next) current.outerHTML = next;
    else current.remove();
  } else if (next) {
    const quote = doc.querySelector('.wren-quote, .wren-forward');
    const holder = document.createElement('div');
    holder.innerHTML = next;
    const node = holder.firstElementChild!;
    if (quote) quote.before(node);
    else doc.append(node);
  }
  return doc.innerHTML;
}

/** Inline images: the editor shows attachment URLs, the message stores cid: references. */
export function cidToUrl(html: string, atts: AttachmentInfo[]) {
  let out = html;
  for (const a of atts) if (a.contentId) out = out.split(`cid:${a.contentId}`).join(`/api/attachments/${a.id}?inline=1`);
  return out;
}
function urlToCid(html: string, atts: AttachmentInfo[]) {
  let out = html;
  for (const a of atts) if (a.contentId) out = out.split(`/api/attachments/${a.id}?inline=1`).join(`cid:${a.contentId}`);
  return out;
}

/** "Sending in 3s…" while undo send waits. Screen readers hear "Sending…" once rather than every tick. */
function SendCountdown({ until }: { until: number }) {
  const left = () => Math.max(0, Math.ceil((until - Date.now()) / 1000));
  const [n, setN] = useState(left);
  useEffect(() => {
    const t = setInterval(() => setN(left()), 250);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [until]);
  return (
    <>
      <span aria-hidden="true" className="whitespace-nowrap tabular-nums">
        {n ? `Sending in ${n}s…` : 'Sending…'}
      </span>
      <span className="sr-only">Sending…</span>
    </>
  );
}

/** Reopen a saved draft (or a send that was undone). A PGP-encrypted one stays locked until it's decrypted here. */
export function draftInit(d: MessageDetail, mailbox: number | null): ComposeInit {
  const encrypted = !d.html && isPgpMessage(d.text);
  const signed = !d.html && d.text ? cleartextOf(d.text) : null;
  return {
    mailbox,
    draftId: d.id,
    from: d.identity ?? d.from.address,
    to: d.to,
    cc: d.cc,
    bcc: d.bcc,
    subject: d.subject,
    html: d.html ? cidToUrl(d.html, d.attachments) : encrypted ? '' : plainToHtml(signed ?? d.text ?? ''),
    attachments: d.attachments,
    privateDays: d.privateLink?.days ?? null,
    followUpAt: d.draftFollowUpAt ?? null,
    ...(encrypted && { encryptedBody: d.text! }),
    sign: !!d.pgpSign || signed !== null,
  };
}

export function ComposeProvider({ children }: { children: ReactNode }) {
  const [windows, setWindows] = useState<Window_[]>([]);
  const seq = useRef(0);
  const { prefs, user } = useSession();

  const open = useCallback(
    (init: ComposeInit = {}) => {
      // A window belongs to the mailbox that was open when it was started.
      const mailbox = init.mailbox !== undefined ? init.mailbox : getApiMailbox();
      setWindows((ws) => {
        if (init.localId && ws.some((w) => w.localId === init.localId)) {
          return ws.map((w) => (w.localId === init.localId ? { ...w, minimized: false } : w));
        }
        if (init.draftId && ws.some((w) => w.draftId === init.draftId)) {
          return ws.map((w) => (w.draftId === init.draftId ? { ...w, minimized: false } : w));
        }
        const from = mailbox ? undefined : init.from || prefs.defaultFrom || user.identities[0]?.address || user.email;
        const sig = signatureFor(prefs, from);
        const start = init.text ? `<p>${plainToHtml(init.text)}</p>` : '';
        const html = init.html ?? (sig ? `${start || '<p><br></p>'}${signatureHtml(sig)}` : start);
        const next = [...ws.map((w) => ({ ...w, minimized: ws.length >= 1 ? true : w.minimized })), { ...init, mailbox, html, key: ++seq.current, minimized: false, maximized: false }];
        return next.slice(-3);
      });
    },
    [prefs, user],
  );

  const openDraft = useCallback(
    async (draftId: number) => {
      const mailbox = getApiMailbox();
      const d = await apiFor(mailbox).get<MessageDetail>(`/api/compose/drafts/${draftId}`);
      open(draftInit(d, mailbox));
    },
    [open],
  );

  const openTemplate = useCallback(
    async (messageId: number, mode: 'reply' | 'replyAll' | 'forward') => {
      const mailbox = getApiMailbox();
      const t = await apiFor(mailbox).get<ComposeInit & { html: string }>(`/api/compose/template?messageId=${messageId}&mode=${mode}`);
      const own = signatureFor(prefs, mailbox ? undefined : t.from);
      const sig = own && prefs.signatureOnReplies ? signatureHtml(own) : '';
      return { ...t, mailbox, html: sig ? t.html.replace(/^<p><br><\/p>/, `<p><br></p>${sig}`) : t.html };
    },
    [prefs],
  );

  const close = (key: number) => setWindows((ws) => ws.filter((w) => w.key !== key));
  const patch = (key: number, p: Partial<Window_>) => setWindows((ws) => ws.map((w) => (w.key === key ? { ...w, ...p } : w)));

  const value = useMemo(() => ({ open, openDraft, openTemplate }), [open, openDraft, openTemplate]);

  return (
    <ComposeCtx.Provider value={value}>
      {children}
      {createPortal(
        <div className="pointer-events-none fixed right-4 bottom-0 z-50 flex items-end gap-3 max-sm:right-0 max-sm:left-0">
          {windows.map((w) => (
            <ComposeWindow
              key={w.key}
              win={w}
              onClose={() => close(w.key)}
              onPatch={(p) => patch(w.key, p)}
              onReopen={(init) => open(init)}
            />
          ))}
        </div>,
        document.body,
      )}
    </ComposeCtx.Provider>
  );
}

function ComposeWindow({ win, onClose, onPatch, onReopen }: { win: Window_; onClose: () => void; onPatch: (p: Partial<Window_>) => void; onReopen: (init: ComposeInit) => void }) {
  const [subject, setSubject] = useState(win.subject ?? '');
  const title = subject.trim() || 'New message';
  const phone = useMediaQuery(PHONE_COMPOSE);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    const frame = panel.current;
    if (!phone || win.minimized || !viewport || !frame) return;
    const resize = () => {
      // Avoid reflowing the editor around the user's own pinch zoom.
      if (viewport.scale !== 1) return;
      frame.style.setProperty('--compose-top', viewport.offsetTop + 'px');
      frame.style.setProperty('--compose-height', viewport.height + 'px');
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
      frame.style.removeProperty('--compose-top');
      frame.style.removeProperty('--compose-height');
    };
  }, [phone, win.minimized]);

  const minimizedBar = win.minimized && (
    <div className="pointer-events-auto w-72 overflow-hidden rounded-t-xl bg-panel shadow-float">
      <div className="flex h-10 cursor-pointer items-center gap-2 bg-[#3c4043] px-3 text-sm text-white dark:bg-panel3" onClick={() => onPatch({ minimized: false })}>
        <span className="flex-1 truncate font-medium">{title}</span>
        <button className="rounded p-1 hover:bg-white/10" aria-label="Expand" onClick={(e) => (e.stopPropagation(), onPatch({ minimized: false }))}>
          <Maximize2 className="size-3.5" />
        </button>
        <button className="rounded p-1 hover:bg-white/10" aria-label="Close" onClick={(e) => (e.stopPropagation(), onClose())}>
          <X className="size-4" />
        </button>
      </div>
    </div>
  );

  const frame = win.maximized
    ? 'fixed inset-x-[6vw] top-[5vh] bottom-[5vh] w-auto rounded-xl'
    : 'h-[min(600px,calc(100vh-80px))] w-[540px] rounded-t-xl';

  return (
    <>
      {!phone && win.maximized && <div className="pointer-events-auto fixed inset-0 bg-black/40" onClick={() => onPatch({ maximized: false })} />}
      {minimizedBar}
      <div ref={panel} className={cx('animate-slide-up pointer-events-auto flex-col overflow-hidden bg-panel shadow-float', win.minimized ? 'hidden' : 'flex', !win.minimized && (phone ? 'compose-phone' : frame))}>
        <div className="flex h-10 shrink-0 items-center gap-1 bg-panel2 pr-1.5 pl-4 text-sm">
          <span className="flex-1 truncate font-medium">{title}</span>
          <IconButton size="sm" label="Minimize" onClick={() => onPatch({ minimized: true, maximized: false })}>
            <Minus className="size-4" />
          </IconButton>
          {!phone && <IconButton size="sm" label={win.maximized ? 'Exit full screen' : 'Full screen'} onClick={() => onPatch({ maximized: !win.maximized })}>
            {win.maximized ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
          </IconButton>}
          <IconButton size="sm" label="Save & close" onClick={onClose}>
            <X className="size-4" />
          </IconButton>
        </div>
        <ComposeForm init={win} onSubjectChange={setSubject} onClose={onClose} onReopen={onReopen} variant="window" />
      </div>
    </>
  );
}

/** The compose form itself — used by floating windows and inline replies. */
export function ComposeForm({
  init,
  onClose,
  onReopen,
  onSubjectChange,
  variant,
  autoFocusBody,
}: {
  init: ComposeInit;
  onClose: () => void;
  onReopen?: (init: ComposeInit) => void;
  onSubjectChange?: (s: string) => void;
  variant: 'window' | 'inline';
  autoFocusBody?: boolean;
}) {
  const { user, prefs } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();
  // Pinned for the life of this form, even if the person switches mailbox meanwhile.
  const [mailboxId] = useState<number | null>(() => (init.mailbox !== undefined ? init.mailbox : getApiMailbox()));
  const api = useMemo(() => apiFor(mailboxId), [mailboxId]);
  const boxes = useMailboxes();
  const box = mailboxId ? boxes.data?.find((b) => b.id === mailboxId) ?? null : null;
  const identities = useMemo(() => (mailboxId ? (box ? [{ address: box.address, name: box.name, kind: 'mailbox' as const }] : []) : user.identities), [mailboxId, box, user.identities]);
  const readOnly = !!box && !box.canSend;

  const draftId = useRef(init.draftId ?? null);
  // In a shared mailbox the server sends from the mailbox's own address.
  const [from, setFrom] = useState(mailboxId ? '' : init.from || user.prefs.defaultFrom || identities[0]?.address || user.email);
  const [to, setTo] = useState<Addr[]>(init.to ?? []);
  const [cc, setCc] = useState<Addr[]>(init.cc ?? []);
  const [bcc, setBcc] = useState<Addr[]>(init.bcc ?? []);
  const [showCc, setShowCc] = useState((init.cc?.length ?? 0) > 0);
  const [showBcc, setShowBcc] = useState((init.bcc?.length ?? 0) > 0);
  const [subject, setSubject] = useState(init.subject ?? '');
  const [attachments, setAttachments] = useState<AttachmentInfo[]>(init.attachments ?? []);
  const [uploading, setUploading] = useState(0);
  const [sending, setSending] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [toolbar, setToolbar] = useState(true);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [followUpAt, setFollowUpAt] = useState<number | null>(init.followUpAt ?? null);
  const [reminderOpen, setReminderOpen] = useState(false);
  const [privateDays, setPrivateDays] = useState<number | null>(init.privateDays ?? null);
  const editor = useRef<RichEditorHandle>(null);
  const html = useRef(init.html ?? '');
  const dirty = useRef(false);
  const editVersion = useRef(0);
  const [revision, setRevision] = useState(0);
  const saving = useRef<Promise<number | null> | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const closed = useRef(false);
  const changingEncryption = useRef(false);

  // PGP. With Encrypt on, the body reaches the server only as ciphertext (drafts: readable by you alone),
  // attachments are encrypted for your key before upload, then re-encrypted for recipients on Send.
  const hasKey = !!storedKey(user.id);
  const [encrypt, setEncrypt] = useState(!!init.encryptedBody || !!init.encrypt);
  const [sign, setSign] = useState(!!init.sign);
  const [locked, setLocked] = useState<string | null>(init.encryptedBody ?? null);
  const { unlock, dialog } = useUnlock();
  const recipients = useMemo(() => [...new Set([...to, ...cc, ...bcc].map((a) => a.address.toLowerCase()))], [to, cc, bcc]);
  const known = useKeyLookup(recipients, hasKey);
  const missing = known.data ? recipients.filter((a) => !known.data[a]?.length) : [];

  const payload = useCallback(
    () => ({
      from,
      to,
      cc,
      bcc,
      subject,
      html: urlToCid(html.current, attachments),
      attachments: attachments.map((a) => a.id),
      replyToId: init.replyToId ?? null,
      forwardOfId: init.forwardOfId ?? null,
      privateDays,
      followUpAt,
      pgpSign: sign,
    }),
    [from, to, cc, bcc, subject, attachments, init.replyToId, init.forwardOfId, privateDays, followUpAt, sign],
  );

  /** What a draft saves. Encrypting: the body only as ciphertext for your own key (still locked: as it was). */
  const draftPayload = useCallback(async () => {
    const p = payload();
    if (!encrypt) return p;
    const own = storedKey(user.id);
    if (!locked && !own) throw new Error('Your PGP key isn’t in this browser any more, so this encrypted draft can’t be saved');
    return { ...p, html: undefined, text: locked ?? (await encryptText(plainText(html.current), [await publicKeyOf(own!)])) };
  }, [payload, encrypt, locked, user.id]);

  const save = useCallback(async (): Promise<number | null> => {
    if (saving.current) {
      await saving.current;
      if (dirty.current && !closed.current) return saveRef.current();
      return draftId.current;
    }
    if (!dirty.current || closed.current) return draftId.current;
    const version = editVersion.current;
    setSaveState('saving');
    const run = (async () => {
      try {
        const p = await draftPayload();
        if (init.localId && !navigator.onLine && savePaused(init.localId, p, attachments)) {
          setSaveState('idle');
          return draftId.current;
        }
        const r = draftId.current
          ? await api.put<{ id: number; attachments: AttachmentInfo[] }>(`/api/compose/drafts/${draftId.current}`, p)
          : await api.post<{ id: number; attachments: AttachmentInfo[] }>('/api/compose/drafts', p);
        if (init.localId) clearPaused(init.localId);
        draftId.current = r.id;
        // Attachments copied from a forwarded message get new ids.
        if (r.attachments.length !== attachments.length || r.attachments.some((a, i) => a.id !== attachments[i]?.id)) {
          html.current = cidToUrl(urlToCid(html.current, attachments), r.attachments);
          const replacements = new Map(attachments.map((a, i) => [a.id, r.attachments[i]]));
          setAttachments((current) => current === attachments ? r.attachments : current.map((a) => replacements.get(a.id) ?? a));
        }
        dirty.current = version !== editVersion.current;
        setSaveState(dirty.current ? 'idle' : 'saved');
        qc.invalidateQueries({ queryKey: ['counters'] });
        return r.id;
      } catch (err) {
        setSaveState('idle');
        // Offline: keep quiet; the draft is saved once the connection is back, or queued on Send.
        if (!isNetworkError(err)) toast({ message: (err as Error).message, tone: 'error' });
        return null;
      } finally {
        saving.current = null;
      }
    })();
    saving.current = run;
    return run;
  }, [draftPayload, attachments, qc, toast, api, init.localId]);
  // Closing saves with what's on screen then, not what it was when the form opened.
  const saveRef = useRef(save);
  saveRef.current = save;

  // Autosave after a pause in typing.
  const markDirty = () => {
    dirty.current = true;
    setRevision(++editVersion.current);
    setSaveState('idle');
  };
  useEffect(() => {
    if (!dirty.current) return;
    const t = setTimeout(() => {
      if (dirty.current && !closed.current && !changingEncryption.current) void saveRef.current();
    }, 1500);
    return () => clearTimeout(t);
  }, [revision]);

  useEffect(() => {
    const retry = () => { if (dirty.current && !closed.current && !changingEncryption.current) void saveRef.current(); };
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, []);

  useEffect(() => onSubjectChange?.(subject), [subject, onSubjectChange]);

  const upload = (files: File[], inline = false) => uploadNow(files, inline, encrypt);
  const uploadNow = async (files: File[], inline = false, encrypted = false) => {
    if (changingEncryption.current) return toast('Wait for attachment encryption to finish changing');
    if (!files.length) return;
    setUploading((n) => n + files.length);
    try {
      const fd = new FormData();
      for (const f of files) {
        if (encrypted) {
          const own = storedKey(user.id);
          if (!own) throw new Error('Set up your PGP key before attaching files to encrypted mail');
          const data = await encryptFile(new Uint8Array(await f.arrayBuffer()), f.name, [await publicKeyOf(own)]);
          fd.append('file', new Blob([data as BlobPart], { type: 'application/octet-stream' }), `${f.name}.pgp`);
        } else fd.append(inline ? 'inline' : 'file', f);
      }
      const r = await api.post<{ attachments: AttachmentInfo[] }>('/api/compose/uploads', fd);
      setAttachments((a) => [...a, ...r.attachments]);
      if (inline && !encrypted) {
        for (const a of r.attachments) editor.current?.insertHtml(`<img src="/api/attachments/${a.id}?inline=1" alt="${escapeHtml(a.filename)}" style="max-width:100%">`);
      }
      markDirty();
    } catch (err) {
      toast({ message: (err as Error).message, tone: 'error' });
    } finally {
      setUploading((n) => n - files.length);
    }
  };

  const handleFiles = (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith('image/'));
    const others = files.filter((f) => !f.type.startsWith('image/'));
    if (images.length) void upload(images, true);
    if (others.length) void upload(others);
  };

  const send = async (sendAt: number | null = null, repeat = '') => {
    if (closed.current) return;
    if (readOnly) {
      toast({ message: `You can read ${box!.address}, but not send from it`, tone: 'error' });
      return;
    }
    if (!to.length && !cc.length && !bcc.length) {
      toast({ message: 'Add at least one recipient', tone: 'error' });
      return;
    }
    if (followUpAt !== null && followUpAt <= (sendAt ?? Date.now())) {
      toast({ message: 'Choose a reminder after the message will be sent', tone: 'error' });
      return;
    }
    if (!subject.trim() && !window.confirm('Send this message without a subject?')) return;
    if (locked) {
      toast('Decrypt this draft before sending it');
      return;
    }
    if (!attachments.length && !uploading) {
      const said = mentionsAttachment(subject, ownText(editor.current?.getHtml() ?? html.current));
      if (said && !window.confirm(`Did you mean to attach files?\n\nYou wrote “${said}”, but there are no files attached. Send anyway?`)) return;
    }
    if (uploading || changingEncryption.current) {
      toast('Wait for attachments to finish uploading');
      return;
    }
    setSending(true);
    let message: Record<string, unknown> | null;
    try {
      message = await sealed();
    } catch (err) {
      setSending(false);
      toast({ message: isNetworkError(err) ? 'You’re offline. Encrypted attachments can be sent once you’re back online.' : (err as Error).message, tone: 'error' });
      return;
    }
    if (!message) return setSending(false);
    const clientSendId = newSendId();
    if (repeat) message.recurrence = { frequency: repeat, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    // Offline: keep it on this device and send it when the connection is back.
    const queueIt = () => {
      if (repeat) {
        toast({ message: 'Couldn’t confirm the repeating send. Check Scheduled when back online before trying again.', tone: 'error' });
        return;
      }
      const queued = queueSend({
        userId: user.id, mailbox: mailboxId, subject, files: encrypt ? undefined : attachments,
        payload: { ...message, clientSendId, draftId: draftId.current, sendAt },
      }, init.localId);
      if (!queued) {
        toast({ message: 'Couldn’t save this message in Outbox. Keep it open and try again when online.', tone: 'error', duration: 9000 });
        return;
      }
      closed.current = true;
      onClose();
      toast('You’re offline. It’ll be sent as soon as you’re back online.');
    };
    if (!navigator.onLine) {
      setSending(false);
      return queueIt();
    }
    try {
      if (saving.current) await saving.current.catch(() => {});
      const submit = (confirmTeamReply = false) =>
        api.post<{ id: number; sendAt: number; undoUntil: number | null }>('/api/compose/send', { ...message, clientSendId, confirmTeamReply, draftId: draftId.current, sendAt });
      const r = await submit().catch((err) => {
        if (!(err instanceof ApiError) || err.code !== 'team_reply' || !err.draftId) throw err;
        draftId.current = err.draftId;
        qc.invalidateQueries({ queryKey: ['threads'] });
        qc.invalidateQueries({ queryKey: ['counters'] });
        return window.confirm(`${err.message}\n\nSend your reply anyway?`) ? submit(true) : null;
      });
      if (!r) return;
      if (init.localId) clearPaused(init.localId);
      qc.invalidateQueries({ queryKey: ['outbox'] });
      closed.current = true;
      onClose();
      qc.invalidateQueries({ queryKey: ['threads'] });
      qc.invalidateQueries({ queryKey: ['thread'] });
      qc.invalidateQueries({ queryKey: ['counters'] });
      const undo = async () => {
        try {
          const res = await api.post<{ draftId: number }>(`/api/compose/messages/${r.id}/cancel`);
          qc.invalidateQueries({ queryKey: ['threads'] });
          qc.invalidateQueries({ queryKey: ['counters'] });
          const d = await api.get<MessageDetail>(`/api/compose/drafts/${res.draftId}`);
          if (onReopen) onReopen(draftInit(d, mailboxId));
          toast(sendAt ? 'Scheduled send cancelled' : 'Sending undone');
        } catch (err) {
          toast({ message: (err as Error).message, tone: 'error' });
        }
      };
      if (sendAt) {
        toast({ message: `${repeat ? 'Repeats ' + repeat + ' from' : 'Send scheduled for'} ${new Date(sendAt).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`, action: { label: 'Undo', onClick: undo } });
      } else {
        const view = { label: 'View message', onClick: () => navigate(`/sent`) };
        const refresh = (after: number) =>
          setTimeout(() => {
            qc.invalidateQueries({ queryKey: ['threads'] });
            qc.invalidateQueries({ queryKey: ['thread'] });
          }, after);
        if (!r.undoUntil) {
          toast({ message: 'Message sent', secondary: view });
        } else {
          const ms = Math.max(1500, r.undoUntil - Date.now());
          // Undo and Send now each end the wait; otherwise "Message sent" follows the countdown, like Gmail.
          let settled = false;
          const sendNow = async () => {
            settled = true;
            try {
              await api.post(`/api/compose/messages/${r.id}/send-now`);
              toast({ message: 'Message sent', secondary: view });
              refresh(1500);
            } catch (err) {
              toast({ message: (err as Error).message, tone: 'error' });
            }
          };
          toast({
            message: <SendCountdown until={Date.now() + ms} />,
            action: {
              label: 'Undo',
              onClick: () => {
                settled = true;
                void undo();
              },
            },
            secondary: { label: 'Send now', onClick: sendNow },
            duration: ms + 500,
          });
          setTimeout(() => {
            if (!settled) toast({ message: 'Message sent', secondary: view });
          }, ms);
          refresh(ms + 1500);
        }
      }
    } catch (err) {
      if (isNetworkError(err)) queueIt();
      else toast({ message: (err as Error).message, tone: 'error' });
    } finally {
      setSending(false);
    }
  };

  /**
   * The message as it goes to the server (and the offline outbox, undo send and scheduled send after it):
   * with Encrypt or Sign on, only ever the PGP text. null: the passphrase prompt was cancelled.
   */
  const sealed = async (): Promise<Record<string, unknown> | null> => {
    const p = payload();
    if (!encrypt && !sign) return p;
    const signer = sign ? ((await unlock()) ?? null) : undefined;
    if (signer === null) return null;
    const text = plainText(html.current);
    if (!encrypt) return { ...p, html: undefined, text: await signText(text, signer!) };

    const keys = [await publicKeyOf(storedKey(user.id)!)];
    const found = await lookupKeys(qc, recipients);
    const lacking = recipients.filter((a) => !found[a]?.length);
    if (lacking.length) throw new Error(`There’s no PGP key for ${lacking.join(', ')}. Remove them or turn off encryption.`);
    for (const a of recipients) {
      const usable = await usableKeys(found[a].map((k) => k.armored));
      if (!usable.length) throw new Error(`The PGP key for ${a} has expired or was revoked. Ask them for a new one, or turn off encryption.`);
      keys.push(...usable);
    }
    // Saved drafts and undone sends may target a different set of recipients now.
    const ownKey = attachments.some((a) => /\.pgp$/i.test(a.filename)) ? await unlock() : undefined;
    if (ownKey === null) return null;
    const files = await Promise.all([
      ...attachments.map(async (a) => ({ name: a.filename, data: await bytesOf(`/api/attachments/${a.id}`, mailboxId) })),
    ]);
    let uploaded: AttachmentInfo[] = [];
    if (files.length) {
      const form = new FormData();
      for (const f of files) {
        const sealed = await resealFile(f.data, f.name, keys, ownKey, signer);
        form.append('file', new Blob([sealed.data as BlobPart], { type: 'application/octet-stream' }), sealed.filename);
      }
      uploaded = (await api.post<{ attachments: AttachmentInfo[] }>('/api/compose/uploads', form)).attachments;
    }
    return { ...p, html: undefined, text: await encryptText(text, keys, signer), attachments: uploaded.map((a) => a.id) };
  };

  const toggleEncrypt = async () => {
    if (uploading || sending || changingEncryption.current) return toast('Wait for the current attachment or send operation to finish');
    if (saving.current) return toast('Wait for the draft to finish saving');
    if (encrypt) {
      if (locked) return toast('Decrypt this draft first');
      if (init.encrypt && !window.confirm('Turn off encryption? This message, including the text it quotes, will be saved and sent unencrypted.')) return;
      const encryptedFiles = attachments.filter((a) => /\.pgp$/i.test(a.filename));
      if (encryptedFiles.length) {
        changingEncryption.current = true;
        setUploading((n) => n + 1);
        try {
          const key = await unlock();
          if (!key) return;
          // Finish every decryption before uploading any plaintext. Do not switch modes on failure.
          const files = await Promise.all(encryptedFiles.map(async (a) => {
            const data = await bytesOf(`/api/attachments/${a.id}`, mailboxId);
            return { attachment: a, data, opened: await unsealFile(data, a.filename, key) };
          }));
          const changed = files.filter((f) => f.opened.data !== f.data);
          if (changed.length) {
            const form = new FormData();
            for (const { opened } of changed) form.append('file', new Blob([opened.data as BlobPart], { type: 'application/octet-stream' }), opened.filename);
            const r = await api.post<{ attachments: AttachmentInfo[] }>('/api/compose/uploads', form);
            if (r.attachments.length !== changed.length) throw new Error('Couldn’t restore all attachments. Encryption is still on.');
            if (saving.current) await saving.current;
            const replacements = new Map(changed.map((f, i) => [f.attachment.id, r.attachments[i]]));
            setAttachments((list) => list.map((a) => replacements.get(a.id) ?? a));
          }
          setEncrypt(false);
        } catch (err) {
          toast({ message: (err as Error).message, tone: 'error' });
          return;
        } finally {
          changingEncryption.current = false;
          setUploading((n) => n - 1);
        }
      } else setEncrypt(false);
    } else {
      if (!hasKey) {
        toast({ message: 'To send encrypted mail, set up your PGP key first', action: { label: 'Settings', onClick: () => navigate('/settings/encryption') } });
        return;
      }
      if (privateDays !== null) return toast('Turn off the private link first: PGP mail can’t be sent as a link');
      if (missing.length) {
        toast({ message: `Encryption needs a PGP key for everyone you write to. There’s none for ${missing.join(', ')}.`, tone: 'error' });
        return;
      }
      setEncrypt(true);
    }
    markDirty();
  };

  const toggleSign = () => {
    if (!sign && !hasKey) {
      toast({ message: 'To sign mail, set up your PGP key first', action: { label: 'Settings', onClick: () => navigate('/settings/encryption') } });
      return;
    }
    if (!sign && privateDays !== null) return toast('Turn off the private link first: PGP mail can’t be sent as a link');
    setSign((v) => !v);
    markDirty();
  };

  const openLocked = async () => {
    const key = await unlock();
    if (!key || !locked) return;
    try {
      const body = plainToHtml((await decryptText(locked, key, [])).text);
      editor.current?.setHtml(body);
      html.current = body;
      setLocked(null);
    } catch (err) {
      toast({ message: `Couldn’t decrypt this draft: ${(err as Error).message}`, tone: 'error' });
    }
  };

  const discard = async () => {
    if (closed.current || sending) return;
    setDiscarding(true);
    closed.current = true;
    if (saving.current) await saving.current;
    if (draftId.current) {
      try {
        await api.del(`/api/compose/drafts/${draftId.current}`);
      } catch (err) {
        closed.current = false;
        setDiscarding(false);
        if (dirty.current) void saveRef.current();
        toast({ message: `Couldn’t discard draft: ${(err as Error).message}`, tone: 'error' });
        return;
      }
      qc.invalidateQueries({ queryKey: ['threads'] });
      qc.invalidateQueries({ queryKey: ['counters'] });
    }
    if (init.localId) clearPaused(init.localId);
    onClose();
    toast('Draft discarded');
  };

  // Save on close if there's anything worth keeping.
  useEffect(
    () => () => {
      if (!closed.current && dirty.current) void saveRef.current();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const ownIdentity = identities.find((i) => i.address === from);

  const changeFrom = (next: string) => {
    const before = signatureFor(prefs, from);
    const after = signatureFor(prefs, next);
    setFrom(next);
    if (before !== after) {
      const updated = swapSignature(editor.current?.getHtml() ?? html.current, after);
      editor.current?.setHtml(updated);
      html.current = updated;
    }
    markDirty();
  };

  return (
    <div
      className="compose-form flex min-h-0 flex-1 flex-col"
      inert={discarding}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          void send();
        }
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        handleFiles([...e.dataTransfer.files]);
      }}
    >
      <div className="compose-fields contents">
        <div className={cx('shrink-0', variant === 'window' ? 'px-3' : 'px-0')}>
          {box && (
            <div className="flex h-10 items-center gap-2 border-b border-line px-1 text-sm">
              <span className="text-muted">From</span>
              <span className="min-w-0 flex-1 truncate">
                {box.name} &lt;{box.address}&gt;
              </span>
              {readOnly && <span className="shrink-0 text-xs text-warn">read only</span>}
            </div>
          )}
          {!mailboxId && identities.length > 1 && (
            <div className="flex h-10 items-center gap-2 border-b border-line px-1">
              <label htmlFor={`from-${draftId.current ?? 'new'}`} className="text-sm text-muted">
                From
              </label>
              <select
                id={`from-${draftId.current ?? 'new'}`}
                value={from}
                onChange={(e) => changeFrom(e.target.value)}
                className="h-8 min-w-0 flex-1 bg-transparent text-sm outline-none"
              >
                {identities.map((i) => (
                  <option key={i.address} value={i.address}>
                    {i.name ? `${i.name} <${i.address}>` : i.address}
                    {i.kind !== 'mailbox' ? ` (${i.kind})` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}
          <RecipientInput
            label="To"
            value={to}
            onChange={(v) => {
              setTo(v);
              markDirty();
            }}
            autoFocus={variant === 'window' && !to.length}
            trailing={
              <span className="flex shrink-0 gap-2 pt-1.5 text-sm text-muted">
                {!showCc && (
                  <button type="button" className="hover:text-fg hover:underline" onClick={() => setShowCc(true)}>
                    Cc
                  </button>
                )}
                {!showBcc && (
                  <button type="button" className="hover:text-fg hover:underline" onClick={() => setShowBcc(true)}>
                    Bcc
                  </button>
                )}
              </span>
            }
          />
          {showCc && (
            <RecipientInput
              label="Cc"
              value={cc}
              onChange={(v) => {
                setCc(v);
                markDirty();
              }}
            />
          )}
          {showBcc && (
            <RecipientInput
              label="Bcc"
              value={bcc}
              onChange={(v) => {
                setBcc(v);
                markDirty();
              }}
            />
          )}
          {variant === 'window' && (
            <input
              value={subject}
              onChange={(e) => {
                setSubject(e.target.value);
                markDirty();
              }}
              aria-label="Subject"
              placeholder="Subject"
              className="h-10 w-full border-b border-line bg-transparent px-1 text-sm outline-none placeholder:text-muted"
            />
          )}
        </div>

        <div className={cx('compose-body flex min-h-0 flex-1 flex-col', variant === 'window' ? 'px-3' : '')}>
          {locked && (
            <div className="my-3 flex flex-wrap items-center gap-3 rounded-xl bg-accent-softer px-4 py-3 text-[13px]">
              <Lock className="size-4 shrink-0 text-accent-ink" aria-hidden />
              <span className="min-w-0 flex-1">This draft is encrypted.</span>
              <Button size="sm" variant="primary" onClick={() => void openLocked()}>
                Decrypt to edit
              </Button>
            </div>
          )}
          <RichEditor
            ref={editor}
            initialHtml={init.html ?? ''}
            autoFocus={autoFocusBody || (variant === 'window' && to.length > 0)}
            placeholder={variant === 'inline' ? 'Write your reply…' : ''}
            showToolbar={toolbar}
            onPasteFiles={handleFiles}
            onChange={(h) => {
              html.current = h;
              markDirty();
            }}
            className={cx('flex-1', locked && 'hidden')}
          />
          {(encrypt || sign) && (
            <p className="flex items-start gap-2 py-1.5 text-xs text-muted">
              {encrypt ? <Lock className="mt-px size-3.5 shrink-0 text-accent-ink" aria-hidden /> : <Signature className="mt-px size-3.5 shrink-0 text-accent-ink" aria-hidden />}
              <span>
                {encrypt ? 'Encrypted with PGP for your recipients and you. ' : 'Signed with your PGP key. '}
                It’s sent as plain text, so formatting and pictures in the text are left out.
                {encrypt && ' The subject isn’t encrypted.'}
                {encrypt && missing.length > 0 && <b className="text-danger"> No PGP key for {missing.join(', ')}: remove them or turn off encryption.</b>}
              </span>
            </p>
          )}
          {(attachments.filter((a) => !a.inline).length > 0 || uploading > 0) && (
            <div className="flex flex-wrap gap-2 py-2">
              {attachments
                .filter((a) => !a.inline)
                .map((a) => (
                  <span key={a.id} className="inline-flex max-w-60 items-center gap-2 rounded-lg border border-line bg-panel2 py-1 pr-1 pl-2.5 text-[13px]">
                    <Paperclip className="size-3.5 shrink-0 text-muted" />
                    <span className="truncate font-medium">{a.filename}</span>
                    <span className="shrink-0 text-xs text-muted">{fileSize(a.size)}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${a.filename}`}
                      className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg"
                      onClick={() => {
                        setAttachments((list) => list.filter((x) => x.id !== a.id));
                        markDirty();
                      }}
                    >
                      <X className="size-3.5" />
                    </button>
                  </span>
                ))}
              {uploading > 0 && (
                <span className="inline-flex items-center gap-2 rounded-lg border border-dashed border-line-strong px-2.5 py-1 text-[13px] text-muted">
                  <Loader2 className="size-3.5 animate-spin" /> Uploading {uploading}…
                </span>
              )}
            </div>
          )}
        </div>

        {followUpAt !== null && (
          <div className="flex shrink-0 items-center gap-2 rounded-lg bg-accent-softer px-3 py-1.5 text-[13px]">
            <AlarmClock className="size-4 shrink-0 text-accent-ink" aria-hidden />
            <button type="button" className="min-w-0 flex-1 text-left hover:underline" onClick={() => setReminderOpen(true)}>
              Remind me if no reply by {longDate(followUpAt)}
            </button>
            <IconButton size="sm" label="Remove reminder" onClick={() => { setFollowUpAt(null); markDirty(); }}>
              <X className="size-4" />
            </IconButton>
          </div>
        )}
        {privateDays !== null && (
          <div className={cx('shrink-0', variant === 'window' ? 'px-3' : '')}>
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-accent-softer px-3 py-1.5 text-[13px]">
              <Lock className="size-4 shrink-0 text-accent-ink" aria-hidden />
              <span className="min-w-0 flex-1">Recipients get a link instead of the message. It stops working after</span>
              <select
                aria-label="The link stops working after"
                value={privateDays}
                onChange={(e) => {
                  setPrivateDays(Number(e.target.value));
                  markDirty();
                }}
                className="h-7 rounded-md border border-line bg-panel px-1.5 text-[13px] outline-none"
              >
                <option value={1}>1 day</option>
                <option value={7}>1 week</option>
                <option value={30}>1 month</option>
              </select>
              <button
                type="button"
                aria-label="Send as a normal message"
                title="Send as a normal message"
                className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg"
                onClick={() => {
                  setPrivateDays(null);
                  markDirty();
                }}
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      <div className={cx('compose-actions flex shrink-0 items-center gap-1 py-2.5', variant === 'window' ? 'px-3' : '')}>
        <div className="flex overflow-hidden rounded-full bg-accent text-accent-fg shadow-sm">
          <button
            type="button"
            disabled={sending || readOnly}
            title={readOnly ? 'You can read this shared mailbox, but not send from it' : undefined}
            onClick={() => void send()}
            className="h-9 pr-4 pl-5 text-sm font-semibold hover:brightness-110 disabled:opacity-60"
          >
            {sending ? 'Sending…' : 'Send'}
          </button>
          <Menu
            align="left"
            trigger={({ onClick }) => (
              <button type="button" aria-label="More send options" onClick={onClick} className="h-9 border-l border-white/25 px-2 hover:brightness-110">
                <ChevronDown className="size-4" />
              </button>
            )}
            items={[
              { label: 'Schedule send', icon: <CalendarClock className="size-4" />, onClick: () => setScheduleOpen(true) },
              { label: followUpAt ? 'Change reminder' : 'Remind me if no reply', icon: <AlarmClock className="size-4" />, onClick: () => setReminderOpen(true) },
            ]}
          />
        </div>
        <IconButton size="sm" label="Formatting options" active={toolbar} onClick={() => setToolbar((t) => !t)}>
          <Type className="size-4" />
        </IconButton>
        <IconButton size="sm" label="Attach files" onClick={() => fileInput.current?.click()}>
          <Paperclip className="size-4" />
        </IconButton>
        <IconButton size="sm" label="Insert photo" onClick={() => imageInput.current?.click()}>
          <ImageIcon className="size-4" />
        </IconButton>
        <IconButton
          size="sm"
          label="Send as private link"
          active={privateDays !== null}
          aria-pressed={privateDays !== null}
          onClick={() => {
            if (privateDays === null && (encrypt || sign)) return toast('A private link can’t be encrypted or signed with PGP. Turn off Encrypt and Sign first.');
            setPrivateDays((d) => (d === null ? 7 : null));
            markDirty();
          }}
        >
          <Lock className="size-4" />
        </IconButton>
        <IconButton size="sm" label={encrypt ? 'Turn off encryption' : 'Encrypt (PGP)'} aria-pressed={encrypt} active={encrypt} onClick={toggleEncrypt} className={cx(encrypt && 'text-accent-ink')}>
          <LockKeyhole className="size-4" />
        </IconButton>
        <IconButton size="sm" label={sign ? 'Turn off signing' : 'Sign (PGP)'} aria-pressed={sign} active={sign} onClick={toggleSign} className={cx(sign && 'text-accent-ink')}>
          <Signature className="size-4" />
        </IconButton>
        <SavedRepliesMenu
          onInsert={(h) => {
            editor.current?.insertHtml(h);
            markDirty();
          }}
          currentHtml={() => editor.current?.getHtml() ?? html.current}
          subject={subject}
        />
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => (void upload([...(e.target.files ?? [])]), (e.target.value = ''))} />
        <input ref={imageInput} type="file" accept="image/*" multiple hidden onChange={(e) => (void upload([...(e.target.files ?? [])], true), (e.target.value = ''))} />
        <span className="ml-auto truncate px-2 text-xs text-faint">
          {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Draft saved' : ownIdentity && identities.length > 1 ? '' : ''}
        </span>
        <IconButton size="sm" label="Discard draft" onClick={() => void discard()}>
          <Trash2 className="size-4" />
        </IconButton>
      </div>

      <ScheduleModal
        open={reminderOpen}
        title="Remind me if no reply by"
        onClose={() => setReminderOpen(false)}
        onPick={(t) => {
          setReminderOpen(false);
          setFollowUpAt(t);
          markDirty();
        }}
      />
      <ScheduleModal
        open={scheduleOpen}
        allowRepeat={!mailboxId && !encrypt && !sign && !privateDays && !followUpAt}
        onClose={() => setScheduleOpen(false)}
        onPick={(t, repeat) => {
          setScheduleOpen(false);
          void send(t, repeat);
        }}
      />
      {dialog}
    </div>
  );
}

function at(daysAhead: number, hour: number, weekday?: number): Date {
  const d = new Date();
  if (weekday !== undefined) {
    const diff = (weekday + 7 - d.getDay()) % 7 || 7;
    d.setDate(d.getDate() + diff);
  } else d.setDate(d.getDate() + daysAhead);
  d.setHours(hour, 0, 0, 0);
  return d;
}

export function ScheduleModal({ open, onClose, onPick, title = 'Schedule send', allowRepeat = false }: {
  open: boolean;
  onClose: () => void;
  onPick: (ts: number, repeat?: string) => void;
  title?: string;
  allowRepeat?: boolean;
}) {
  const [repeat, setRepeat] = useState('');
  useEffect(() => { if (!open) setRepeat(''); }, [open]);
  const choose = (ts: number) => onPick(ts, allowRepeat ? repeat : '');
  const [custom, setCustom] = useState('');
  const presets = [
    { label: 'Tomorrow morning', date: at(1, 8) },
    { label: 'Tomorrow afternoon', date: at(1, 13) },
    { label: 'Monday morning', date: at(0, 8, 1) },
  ];
  return (
    <Modal open={open} onClose={onClose} title={title} width="max-w-sm">
      {allowRepeat && (
        <div className="mb-3 border-b border-line pb-3">
          <label className="flex items-center gap-3 text-sm font-medium">
            Repeat
            <Select value={repeat} onChange={(e) => setRepeat(e.target.value)}>
              <option value="">Never</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
            </Select>
          </label>
          {repeat && (
            <p className="mt-2 text-xs text-muted">
              Choose the first send below. Repeats {repeat} at this time ({Intl.DateTimeFormat().resolvedOptions().timeZone}) until stopped in Scheduled.
              {repeat === 'monthly' && ' Shorter months use the last day.'}
            </p>
          )}
        </div>
      )}
      <div className="-mx-2 flex flex-col">
        {presets.map((p) => (
          <button key={p.label} onClick={() => choose(p.date.getTime())} className="flex items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm hover:bg-hover">
            <span>{p.label}</span>
            <span className="text-muted">{p.date.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
          </button>
        ))}
      </div>
      <div className="mt-3 border-t border-line pt-4">
        <label className="mb-1.5 block text-[13px] font-medium">Pick date & time</label>
        <div className="flex gap-2">
          <Input className="compose-schedule-date" type="datetime-local" value={custom} onChange={(e) => setCustom(e.target.value)} />
          <Button
            variant="primary"
            disabled={!custom || new Date(custom).getTime() < Date.now() + 60_000}
            onClick={() => choose(new Date(custom).getTime())}
          >
            Save
          </Button>
        </div>
      </div>
    </Modal>
  );
}

interface SavedReply {
  id: number;
  name: string;
  html: string;
}

export function useSavedReplies() {
  return useQuery({ queryKey: ['me', 'saved-replies'], queryFn: () => apiFor(null).get<{ replies: SavedReply[] }>('/api/me/saved-replies').then((r) => r.replies), staleTime: 60_000 });
}

/** Insert a saved reply, or save what's written as a new one. */
function SavedRepliesMenu({ onInsert, currentHtml, subject }: { onInsert: (html: string) => void; currentHtml: () => string; subject: string }) {
  const replies = useSavedReplies();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  return (
    <Menu
      align="left"
      width="w-64"
      trigger={({ onClick }) => (
        <IconButton size="sm" label="Saved replies" onClick={onClick}>
          <FileText className="size-4" />
        </IconButton>
      )}
      items={[
        ...(replies.data ?? []).map((r) => ({ label: r.name, onClick: () => onInsert(r.html) })),
        ...(replies.data?.length ? [{ divider: true }] : []),
        {
          label: 'Save this message as a reply…',
          onClick: async () => {
            // Without the signature and quoted text: just what was written.
            const doc = document.createElement('div');
            doc.innerHTML = currentHtml();
            doc.querySelectorAll('.wren-signature, .wren-quote, .wren-forward').forEach((n) => n.remove());
            const body = doc.innerHTML.trim();
            if (!doc.textContent?.trim()) return void toast({ message: 'Write something first', tone: 'error' });
            const name = window.prompt('Name this saved reply', subject.replace(/^(re|fwd?):\s*/i, '').slice(0, 60))?.trim();
            if (!name) return;
            try {
              await apiFor(null).post('/api/me/saved-replies', { name, html: body });
              qc.invalidateQueries({ queryKey: ['me', 'saved-replies'] });
              toast(`Saved “${name}”`);
            } catch (err) {
              toast({ message: (err as Error).message, tone: 'error' });
            }
          },
        },
        { label: 'Manage saved replies', onClick: () => navigate('/settings/replies') },
      ]}
    />
  );
}
