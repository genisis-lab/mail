import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useQueries } from '@tanstack/react-query';
import { Inbox, Mail, Paperclip, Pin, RefreshCw } from 'lucide-react';
import type { ThreadSummary } from '../../../shared/types';
import { accountHref, useAccounts, type BrowserAccount } from '../../lib/accounts';
import { apiFor, qs } from '../../lib/api';
import { shortDate } from '../../lib/format';
import { useSession } from '../../lib/session';
import { cx, Empty, Spinner } from '../../components/ui';

const PAGE = 50;
type Page = { threads: ThreadSummary[]; total: number };
type Item = { t: ThreadSummary; account: BrowserAccount };

export function AllInboxes() {
  const [params] = useSearchParams();
  // Start at the top when the account or search changes.
  return <CombinedList key={params.toString()} />;
}

function CombinedList() {
  const { user } = useSession();
  const signedIn = useAccounts();
  const [params, setParams] = useSearchParams();
  const accounts = signedIn.data?.accounts ?? [];
  const selected = params.get('fromAccount') ?? '';
  const visible = accounts.filter((a) => !selected || String(a.id) === selected);
  const q = params.get('q')?.trim() ?? '';
  const unread = params.get('unread') === '1';
  const inbox = params.get('scope') === 'inbox';
  const [limit, setLimit] = useState(PAGE);
  const [pages, setPages] = useState<Record<number, number>>({});
  const change = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  };

  // To display the newest N across accounts, first collect up to N from each.
  // Request later pages only for accounts that have older conversations.
  const requests = visible.flatMap((account) =>
    Array.from({ length: pages[account.id] ?? 1 }, (_, i) => ({ account, page: i + 1 })),
  );
  const lists = useQueries({
    queries: requests.map(({ account, page }) => ({
      queryKey: ['threads', 'all-inboxes', account.id, q, unread, inbox, page],
      queryFn: () => apiFor(null, account.id).get<Page>('/api/mail/threads' + qs({
        view: 'inbox', pageSize: PAGE, page, q, unreadOnly: unread ? 1 : undefined, inboxOnly: inbox ? 1 : undefined,
      })),
      refetchInterval: 30_000,
      retry: 1,
    })),
  });
  const items = new Map<string, Item>();
  const totals = new Map<number, number>();
  const failed = new Map<number, BrowserAccount>();
  lists.forEach((list, i) => {
    const { account, page } = requests[i];
    if (list.isError) failed.set(account.id, account);
    if (!list.data) return;
    if (page === 1) totals.set(account.id, list.data.total);
    for (const t of list.data.threads) items.set(`${account.id}:${t.id}`, { account, t });
  });
  const rows = [...items.values()].sort(({ t: a }, { t: b }) =>
    (!q && Number(!!b.pinned) - Number(!!a.pinned)) ||
    (b.sortDate ?? b.date) - (a.sortDate ?? a.date) || b.id - a.id,
  ).slice(0, limit);
  const loading = signedIn.isLoading || lists.some((list) => list.isLoading);
  const total = [...totals.values()].reduce((sum, n) => sum + n, 0);
  const more = () => {
    const next = { ...pages };
    for (const [id, count] of totals) next[id] = Math.min(Math.ceil(count / PAGE), limit / PAGE + 1) || 1;
    setPages(next);
    setLimit(limit + PAGE);
  };
  const missing = selected && !visible.length && !loading;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2 max-sm:px-3">
        <h1 className="mr-auto text-[15px] font-medium">All Inboxes</h1>
        {loading && <Spinner className="size-4" />}
        <select aria-label="Filter by account" value={selected} onChange={(e) => change('fromAccount', e.target.value)}
          className="max-w-52 min-w-0 truncate rounded-lg border border-line bg-panel px-2 py-1.5 text-xs max-sm:max-w-36">
          <option value="">All accounts</option>
          {accounts.map((a) => <option key={a.id} value={a.id}>{a.email}</option>)}
        </select>
        {q && <select aria-label="Search scope" value={inbox ? 'inbox' : ''} onChange={(e) => change('scope', e.target.value)}
          className="rounded-lg border border-line bg-panel px-2 py-1.5 text-xs">
          <option value="">All mail</option><option value="inbox">Inboxes only</option>
        </select>}
        <button type="button" aria-pressed={unread} onClick={() => change('unread', unread ? '' : '1')}
          className={cx('flex items-center gap-1.5 rounded-lg border px-2 py-1.5 text-xs font-medium', unread ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line hover:bg-hover')}>
          <Mail className="size-4" /> Unread
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto max-md:pb-24">
        {signedIn.isError && <div role="alert" className="p-4 text-sm">Couldn’t load accounts. <button className="underline" onClick={() => void signedIn.refetch()}>Retry</button></div>}
        {missing && !signedIn.isError && <div role="alert" className="p-4 text-sm">Account signed out. <button className="underline" onClick={() => change('fromAccount', '')}>Show all accounts</button></div>}
        {[...failed.values()].map((a) => (
          <div role="alert" key={a.id} className="flex items-center gap-2 border-b border-line bg-panel2 p-3 text-sm">
            <span className="min-w-0 flex-1 break-words">Couldn’t refresh {a.email}. Some messages may be missing.</span>
            <button className="flex items-center gap-1 text-accent-ink" onClick={() => lists.forEach((list, i) => {
              if (requests[i].account.id === a.id && list.isError) void list.refetch();
            })}><RefreshCw className="size-4" />Retry</button>
          </div>
        ))}
        {!loading && !rows.length && !failed.size && !signedIn.isError && !missing && (
          <Empty icon={<Inbox className="size-7" />} title={q ? 'No matching conversations' : unread ? 'No unread mail' : selected ? 'This inbox is empty' : 'Every inbox is empty'} />
        )}
        <div role="list" aria-label="All Inboxes">
          {rows.map(({ t, account }) => (
            <Row key={`${account.id}:${t.id}`} t={t} account={account} here={account.id === user.id} search={params.toString()} />
          ))}
        </div>
        {total > rows.length && (
          <div className="flex justify-center py-3">
            <button type="button" className="rounded-lg px-4 py-2 text-sm font-medium text-accent-ink hover:bg-hover disabled:opacity-50" disabled={loading} onClick={more}>
              Load older mail ({rows.length} of {total})
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function Row({ t, account, here, search }: Item & { here: boolean; search: string }) {
  const from = t.participants.filter((p) => !p.me).map((p) => p.name || p.address);
  const className = cx(
    'flex h-11 items-center gap-3 border-b border-line px-4 text-sm transition-colors hover:bg-hover max-sm:grid max-sm:h-auto max-sm:grid-cols-[minmax(0,1fr)_auto_auto] max-sm:gap-x-2 max-sm:gap-y-0.5 max-sm:px-3 max-sm:py-2',
    t.unread ? 'bg-unread-row font-bold' : 'bg-read-row dark:text-muted',
  );
  const content = (
    <>
      <span className="flex w-44 min-w-0 shrink-0 items-center gap-1.5 max-md:w-28 max-sm:w-auto">
        {t.pinned && <Pin className="size-3.5 shrink-0 text-accent-ink" aria-label="Pinned" />}
        <span className="truncate">{from.slice(-2).join(', ') || (t.hasDraft ? 'Draft' : 'Me')}</span>
      </span>
      <span className="max-w-40 truncate rounded bg-panel3 px-1.5 text-[11px] leading-[18px] font-normal text-muted max-sm:max-w-28" title={account.email}>{account.email}</span>
      <span className="min-w-0 flex-1 truncate max-sm:col-span-3 max-sm:row-start-2">
        {t.hasAttachments && <Paperclip className="mr-1 inline size-3.5 text-muted" aria-label="Has attachments" />}
        {t.subject || '(no subject)'}
        {t.snippet && <span className="font-normal text-muted"> – {t.snippet}</span>}
      </span>
      <span className={cx('shrink-0 text-right text-xs sm:w-16', t.unread ? 'text-fg' : 'font-normal text-muted')}>{shortDate(t.date)}</span>
    </>
  );
  const path = `/all-inboxes/${t.id}${search ? '?' + search : ''}`;
  return here ? <Link role="listitem" to={path} className={className}>{content}</Link>
    : <a role="listitem" href={accountHref(account, path)} className={className}>{content}</a>;
}
