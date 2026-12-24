import { useEffect, useState, type ReactNode } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, CircleAlert, CloudOff, RefreshCw, SendHorizontal } from 'lucide-react';
import type { MessageDetail } from '../../../shared/types';
import { Link } from 'react-router';
import { cidToUrl, draftInit, type ComposeInit, useCompose } from '../../components/Compose';
import { Button, Empty, IconButton, Spinner } from '../../components/ui';
import { useToast } from '../../components/toast';
import { apiFor, getApiMailbox, qs } from '../../lib/api';
import { longDate } from '../../lib/format';
import { useMailbox } from '../../lib/mailbox';
import { flushOutbox, readOutbox, stopLocal, type QueuedSend } from '../../lib/outbox';
import { cleartextOf, isPgpMessage, plainToHtml } from '../../lib/pgp';
import { useSession } from '../../lib/session';

interface Job {
  job: number;
  id: number;
  threadId: number;
  subject: string;
  sender: string;
  status: 'queued' | 'sending' | 'failed';
  nextAttempt: number;
  error: string | null;
  recurrence: string | null;
  canStop: boolean;
}

export function OutboxPage() {
  const toast = useToast();
  const { user } = useSession();
  const { current } = useMailbox();
  const mailbox = getApiMailbox();
  const api = apiFor(mailbox, user.id);
  const qc = useQueryClient();
  const compose = useCompose();
  const [waiting, setWaiting] = useState(readOutbox);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [busy, setBusy] = useState(false);
  const local = (waiting ?? []).filter((item) => item.userId === user.id && item.mailbox === mailbox);
  useEffect(() => {
    const update = () => {
      setWaiting(readOutbox());
      setOnline(navigator.onLine);
    };
    const events = ['wren:outbox', 'storage', 'online', 'offline'];
    events.forEach((e) => window.addEventListener(e, update));
    return () => events.forEach((e) => window.removeEventListener(e, update));
  }, []);

  const jobs = useInfiniteQuery({
    queryKey: ['outbox', user.id, mailbox],
    enabled: current?.canSend !== false,
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => api.get<{ items: Job[]; next: number | null }>(`/api/compose/outbox${qs({ before: pageParam })}`),
    getNextPageParam: (page) => page.next,
    refetchInterval: 15_000,
    retry: false,
  });
  const remote = jobs.data?.pages.flatMap((page) => page.items) ?? [];

  const act = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      toast({ message: (err as Error).message, tone: 'error' });
    } finally {
      setBusy(false);
      for (const key of ['outbox', 'threads', 'thread', 'counters']) void qc.invalidateQueries({ queryKey: [key] });
    }
  };

  const stop = async (job: Job, edit: boolean) => {
    if (job.recurrence && !window.confirm('Stopping this message also ends all future repeats. Continue?')) return;
    const { draftId } = await api.post<{ draftId: number }>(`/api/compose/messages/${job.id}/cancel?job=${job.job}`);
    if (edit) {
      // A mailbox switch during cancellation must not reopen a draft belonging to a different account.
      const draft = await api.get<MessageDetail>(`/api/compose/drafts/${draftId}`);
      compose.open(draftInit(draft, mailbox));
    } else toast('Sending cancelled. The message is in Drafts.');
  };

  const changeLocal = async (item: QueuedSend, edit: boolean) => {
    if (!edit && !window.confirm('Remove this copy from the device? Any draft already saved on the server will stay in Drafts.')) return;
    if (!(await stopLocal(item.id, edit))) throw new Error('Couldn’t stop this message. Check Outbox and Sent before trying again.');
    if (!edit) return;
    const p = item.payload as ComposeInit & { pgpSign?: boolean };
    const encrypted = !!p.text && isPgpMessage(p.text);
    const signed = p.text && cleartextOf(p.text);
    compose.open({
      localId: item.id, mailbox, draftId: p.draftId, from: p.from, to: p.to, cc: p.cc, bcc: p.bcc, subject: p.subject,
      html: encrypted ? '' : p.html ? cidToUrl(p.html, item.files ?? []) : plainToHtml(signed ?? p.text ?? ''),
      attachments: item.files, privateDays: p.privateDays, replyToId: p.replyToId, forwardOfId: p.forwardOfId,
      encryptedBody: encrypted ? p.text : undefined, sign: !!p.pgpSign || !!signed, followUpAt: p.followUpAt,
    });
    toast('Sending paused. Choose Send when your changes are ready.');
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-line px-4">
        <h1 className="flex-1 text-[15px] font-medium">Outbox</h1>
        {jobs.isFetching && <Spinner className="size-4" />}
        <IconButton label="Refresh outbox" disabled={!online || current?.canSend === false} onClick={() => void jobs.refetch()}>
          <RefreshCw className="size-4" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-20">
        {waiting === null && <p role="alert" className="p-4 text-sm text-danger">Couldn’t read Outbox on this device. Existing data has been kept.</p>}
        {local.map((item) => {
          const files = item.payload.attachments;
          const editable = !Array.isArray(files) || files.length === (item.files?.length ?? 0);
          const at = item.payload.sendAt;
          return (
            <Row key={item.id} icon={<CloudOff className="size-5" />} title={item.subject}
              detail={item.paused ? 'Paused on this device' : 'Waiting on this device' + (typeof at === 'number' ? ' · ' + longDate(at) : '')}>
              {!item.paused && <Button size="sm" disabled={busy || !online} onClick={() => void act(() =>
                flushOutbox(user.id, (message, error) => toast({ message, tone: error ? 'error' : 'default' }), item.id))}>Retry</Button>}
              {editable && <Button size="sm" disabled={busy} onClick={() => void act(() => changeLocal(item, true))}>Edit</Button>}
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(() => changeLocal(item, false))}>{item.paused ? 'Remove' : 'Cancel'}</Button>
            </Row>
          );
        })}
        {current?.canSend === false ? <p className="p-4 text-sm text-muted">You can’t send from this mailbox.</p>
          : (!online || jobs.isError) && <p role="status" className="p-4 text-sm text-muted">Can’t refresh messages waiting on the server.</p>}
        {remote.map((job) => {
          const status = job.status === 'failed' ? 'Not delivered' : job.status === 'sending' ? 'Sending…'
            : job.nextAttempt > Date.now() ? (job.error ? 'Retrying ' : 'Scheduled ') + longDate(job.nextAttempt) : 'Queued';
          return (
            <Row key={job.job} title={<Link className="hover:underline" to={`/sent/${job.threadId}`}>{job.subject || '(no subject)'}</Link>}
              detail={`${job.sender} · ${status}${job.recurrence ? ' · Repeats ' + job.recurrence : ''}`}
              icon={job.status === 'failed' ? <CircleAlert className="size-5 text-danger" /> : <CalendarClock className="size-5" />} error={job.error}>
              {job.status === 'failed' && <Button size="sm" disabled={busy || !online} onClick={() => void act(async () => {
                await api.post(`/api/mail/messages/${job.id}/retry?job=${job.job}`);
                toast('Queued for another attempt');
              })}>Retry</Button>}
              {job.canStop && <>
                <Button size="sm" disabled={busy || !online} onClick={() => void act(() => stop(job, true))}>Edit</Button>
                <Button size="sm" variant="ghost" disabled={busy || !online} onClick={() => void act(() => stop(job, false))}>Cancel</Button>
              </>}
            </Row>
          );
        })}
        {jobs.hasNextPage && <Button className="m-4" disabled={!online || jobs.isFetching} onClick={() => void jobs.fetchNextPage()}>Load older</Button>}
        {waiting !== null && !remote.length && !local.length && jobs.isSuccess && online &&
          <Empty icon={<SendHorizontal className="size-6" />} title="Your outbox is empty">Messages waiting to send and failed deliveries appear here.</Empty>}
      </div>
    </div>
  );
}

function Row({ title, detail, error, icon, children }: { title: ReactNode; detail: string; error?: string | null; icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
      <span className="text-muted">{icon}</span>
      <div className="min-w-0 flex-1 basis-56">
        <div className="truncate text-sm font-medium">{title || '(no subject)'}</div>
        <div className="mt-1 text-xs break-words text-muted">{detail}</div>
        {error && <div className="mt-1 text-xs break-words text-danger">{error}</div>}
      </div>
      <div className="ml-auto flex flex-wrap gap-1">{children}</div>
    </div>
  );
}
