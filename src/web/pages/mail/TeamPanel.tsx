import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, MessageSquareLock, RotateCcw } from 'lucide-react';
import { apiFor } from '../../lib/api';
import { longDate } from '../../lib/format';
import { Button, Select, Textarea } from '../../components/ui';
import { useToast } from '../../components/toast';

interface Team {
  members: { id: number; name: string; email: string }[];
  me: number;
  assignedTo: number | null;
  resolved: boolean;
  notes: { id: number; author: string; text: string; createdAt: number }[];
  olderNotes: boolean;
}

type Change = { type: 'assign'; memberId: number | null } | { type: 'resolve'; resolved: boolean } | { type: 'note'; text: string };

/** Notes have their own endpoint and never join the message HTML, printout, offline cache or reply editor. */
export function TeamPanel({ box, thread }: { box: number; thread: number }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [opened, setOpened] = useState(false);
  const [note, setNote] = useState('');
  const key = ['team', box, thread];
  const url = `/api/mail/threads/${thread}/team`;
  const team = useQuery({
    queryKey: key, queryFn: () => apiFor(box).get<Team>(url),
    refetchInterval: opened ? 10_000 : 30_000, gcTime: 0, retry: false,
  });
  const change = useMutation({
    mutationFn: (action: Change) => apiFor(box).post<Team>(url, action),
    onMutate: () => qc.cancelQueries({ queryKey: key }),
    onSuccess: (data, action) => {
      qc.setQueryData(key, data);
      if (action.type === 'note') setNote('');
      else void qc.invalidateQueries({ queryKey: ['threads'] });
    },
    onError: (err) => toast({ tone: 'error', message: err.message }),
  });
  if (team.isError) return <Button size="sm" className="no-print mb-2" onClick={() => void team.refetch()}>Retry loading team details</Button>;
  const data = team.data;
  if (!data) return null;
  return (
    <section aria-label="Shared mailbox team" className="no-print mb-4 rounded-xl border border-line bg-panel2 px-3 py-2 sm:ml-14">
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="Assign conversation" className="min-w-0 flex-1 basis-40" disabled={change.isPending}
          value={data.assignedTo ?? ''} onChange={(e) => change.mutate({ type: 'assign', memberId: Number(e.target.value) || null })}>
          <option value="">Unassigned</option>
          {data.members.map((m) => <option key={m.id} value={m.id}>{m.name || m.email}{m.id === data.me ? ' (me)' : ''}</option>)}
        </Select>
        <Button size="sm" variant="ghost" aria-expanded={opened} onClick={() => setOpened(!opened)} icon={<MessageSquareLock className="size-4" />}>
          Internal notes{data.notes.length ? ` (${data.notes.length}${data.olderNotes ? '+' : ''})` : ''}
        </Button>
        <Button size="sm" disabled={change.isPending} onClick={() => change.mutate({ type: 'resolve', resolved: !data.resolved })}
          icon={data.resolved ? <RotateCcw className="size-4" /> : <Check className="size-4" />}>
          {data.resolved ? 'Reopen' : 'Resolve'}
        </Button>
      </div>
      {opened && (
        <div className="mt-3 border-t border-line pt-3 text-sm">
          <p className="text-xs text-muted">Only mailbox members can see these notes. They’re never included in replies.</p>
          {data.olderNotes && <p className="my-1 text-xs text-muted">Showing the latest 50 notes.</p>}
          <ol className="max-h-60 overflow-y-auto">
            {data.notes.map((item) => (
              <li className="my-2" key={item.id}>
                <b>{item.author}</b> <span className="text-xs text-muted">{longDate(item.createdAt)}</span>
                <p className="break-words whitespace-pre-wrap">{item.text}</p>
              </li>
            ))}
          </ol>
          <Textarea aria-label="Internal note" placeholder="Leave a note for the team" className="mt-2" value={note} disabled={change.isPending} maxLength={2000} onChange={(e) => setNote(e.target.value)} />
          <Button className="mt-2" size="sm" variant="primary" disabled={change.isPending || !note.trim()} onClick={() => change.mutate({ type: 'note', text: note.trim() })}>Add note</Button>
        </div>
      )}
    </section>
  );
}
