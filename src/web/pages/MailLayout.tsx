import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlarmClock,
  BookmarkPlus,
  CalendarClock,
  CalendarDays,
  Check,
  ChevronDown,
  Clock,
  Download,
  File,
  Flag,
  HelpCircle,
  Inbox,
  LogOut,
  Mails,
  Menu as MenuIcon,
  MoreVertical,
  OctagonAlert,
  OctagonPause,
  Pencil,
  Plus,
  Search,
  SearchCheck,
  Send,
  Settings,
  Shield,
  SlidersHorizontal,
  Star,
  Tag,
  Trash2,
  UserPlus,
  Users,
  X,
  CloudOff,
  MailMinus,
  SendHorizontal,
  Package,
  Layers,
} from 'lucide-react';
import type { Label, View } from '../../shared/types';
import { openAccount, signOut, useAccounts } from '../lib/accounts';
import { flushOutbox, queuedSends } from '../lib/outbox';
import { mailtoMessage, sharedMessage } from '../lib/share';
import { api } from '../lib/api';
import { buildSearchQuery, filterFromSearch, searchCategories, searchFields, searchFolders, searchSpans, searchTokens } from '../lib/search';
import { useHotkeys } from '../lib/hotkeys';
import { MailboxProvider, useMailbox } from '../lib/mailbox';
import { useNewMailNotifications, useOtherAccountNotifications, useUnreadTitle } from '../lib/notify';
import { useInstallPrompt } from '../lib/pwa';
import { inboxCount, useCounters, useLabels, useSession } from '../lib/session';
import { Avatar, refreshAvatar } from '../components/Avatar';
import { useCompose } from '../components/Compose';
import { LogoMark } from '../components/Logo';
import { useToast } from '../components/toast';
import { Button, Checkbox, cx, Field, IconButton, Input, Kbd, Menu, Modal, Select, useDialogFocus } from '../components/ui';
import { AdminUnlockBar } from '../components/AdminUnlock';
import { ThreadList } from './mail/ThreadList';
import { ThreadView } from './mail/ThreadView';
import { AllInboxes } from './mail/AllInboxes';
import { SettingsPage } from './settings/SettingsPage';
import { ContactsPage } from './ContactsPage';
import { CalendarPage } from './CalendarPage';
import { PackagesPage } from './PackagesPage';
import { OutboxPage } from './mail/OutboxPage';
import { SubscriptionsPage } from './SubscriptionsPage';

const NAV: { view: View; label: string; icon: ReactNode; count?: 'inbox' | 'drafts' | 'spam' | 'scheduled' | 'snoozed' | 'starred'; countStyle?: 'bold' | 'muted' }[] = [
  { view: 'inbox', label: 'Inbox', icon: <Inbox className="size-[18px]" />, count: 'inbox', countStyle: 'bold' },
  { view: 'starred', label: 'Starred', icon: <Star className="size-[18px]" /> },
  { view: 'snoozed', label: 'Snoozed', icon: <Clock className="size-[18px]" />, count: 'snoozed', countStyle: 'muted' },
  { view: 'important', label: 'Important', icon: <Flag className="size-[18px]" /> },
  { view: 'sent', label: 'Sent', icon: <Send className="size-[18px]" /> },
  { view: 'waiting', label: 'Waiting for replies', icon: <AlarmClock className="size-[18px]" /> },
  { view: 'scheduled', label: 'Scheduled', icon: <CalendarClock className="size-[18px]" />, count: 'scheduled', countStyle: 'muted' },
  { view: 'drafts', label: 'Drafts', icon: <File className="size-[18px]" />, count: 'drafts', countStyle: 'muted' },
  { view: 'all', label: 'All Mail', icon: <Mails className="size-[18px]" /> },
  { view: 'spam', label: 'Spam', icon: <OctagonAlert className="size-[18px]" />, count: 'spam', countStyle: 'muted' },
  { view: 'trash', label: 'Trash', icon: <Trash2 className="size-[18px]" /> },
];

/** Pages under the folders: the calendar, packages from shipping mail, and the senders of list mail. */
const PAGES: { to: string; label: string; title: string; icon: ReactNode }[] = [
  { to: '/outbox', label: 'Outbox', title: 'Outbox', icon: <SendHorizontal className="size-[18px]" /> },
  { to: '/calendar', label: 'Calendar', title: 'Calendar', icon: <CalendarDays className="size-[18px]" /> },
  { to: '/packages', label: 'Packages', title: 'Packages', icon: <Package className="size-[18px]" /> },
  { to: '/subscriptions', label: 'Subscriptions', title: 'Manage subscriptions', icon: <MailMinus className="size-[18px]" /> },
];

export const LABEL_COLORS = ['#64748b', '#ef4444', '#f97316', '#eab308', '#22c55e', '#14b8a6', '#3b82f6', '#6366f1', '#a855f7', '#ec4899'];

export function MailLayout() {
  return (
    <MailboxProvider>
      <MailShell />
    </MailboxProvider>
  );
}

export interface SavedSearch {
  id: number;
  name: string;
  query: string;
  position: number;
}

export function useSavedSearches() {
  return useQuery({ queryKey: ['me', 'saved-searches'], queryFn: () => api.get<{ searches: SavedSearch[] }>('/api/me/saved-searches').then((r) => r.searches), staleTime: 60_000 });
}

/** Phones show a floating Compose button on mail lists (not in a conversation or settings). */
function isListPath(pathname: string): boolean {
  const parts = pathname.split('/').filter(Boolean);
  if (!parts.length) return true;
  if (parts[0] === 'settings' || parts[0] === 'contacts') return false;
  if (parts[0] === 'label' || parts[0] === 'search') return parts.length <= 2;
  return parts.length === 1;
}

function MailShell() {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('wren.sidebar') === 'collapsed');
  const [mobileOpen, setMobileOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const compose = useCompose();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, prefs, instance, isAdmin, isHelpdesk } = useSession();
  const canOpenAdmin = isAdmin || isHelpdesk;
  const mailbox = useMailbox();
  const counters = useCounters();
  const accounts = useAccounts().data?.accounts;
  const gPrefix = useRef(0);
  // Several accounts signed in here: say whose tab this is, and count everyone's unread mail on the app icon.
  const several = (accounts?.length ?? 0) > 1;
  const unread = inboxCount(counters.data, prefs.inboxTabs);
  const own = mailbox.current ? accounts?.find((a) => a.id === user.id)?.unread : unread;
  const others = accounts?.filter((a) => a.id !== user.id).reduce((n, a) => n + a.unread, 0) ?? 0;
  useUnreadTitle(mailbox.current ? mailbox.current.address : 'Inbox', unread, instance.name, several ? user.email : undefined, several ? (own ?? 0) + others : undefined);
  useNewMailNotifications(prefs.notifications, user.id, mailbox.current?.id ?? null, several ? user.email : undefined);
  useOtherAccountNotifications(accounts, user.id);

  // A new message from outside: the installed app's "Compose" shortcut (?compose=1), a mailto: link (?mailto=),
  // or something shared from another app (?share=, kept by the service worker).
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const [isNew, mailto, share] = [params.get('compose') === '1', params.get('mailto'), params.get('share')];
    if (!isNew && mailto === null && share === null) return;
    for (const k of ['compose', 'mailto', 'share']) params.delete(k);
    navigate({ pathname: location.pathname, search: params.toString() ? `?${params}` : '' }, { replace: true });
    if (mailto !== null) compose.open(mailtoMessage(mailto) ?? {});
    else if (share !== null && /^\d{1,20}$/.test(share)) {
      sharedMessage(share)
        .then((init) => compose.open(init ?? {}))
        .catch((e: Error) => {
          compose.open();
          toast({ message: `Couldn’t attach what you shared: ${e.message}`, tone: 'error' });
        });
    } else compose.open();
  }, [location.search, location.pathname, navigate, compose, toast]);

  useEffect(() => setMobileOpen(false), [location.pathname]);
  useEffect(() => localStorage.setItem('wren.sidebar', collapsed ? 'collapsed' : 'open'), [collapsed]);

  useHotkeys((key) => {
    if (!prefs.keyboardShortcuts) return;
    if (Date.now() - gPrefix.current < 1200) {
      gPrefix.current = 0;
      const go: Record<string, string> = { i: '/inbox', s: '/starred', t: '/sent', d: '/drafts', a: '/all', b: '/snoozed', c: '/contacts', '!': '/spam' };
      if (go[key]) {
        navigate(go[key]);
        return true;
      }
    }
    if (key === 'g') {
      gPrefix.current = Date.now();
      return true;
    }
    if (key === 'c') {
      compose.open();
      return true;
    }
    if (key === '/') {
      document.getElementById('wren-search')?.focus();
      return true;
    }
    if (key === '?') {
      setShortcutsOpen(true);
      return true;
    }
  });

  return (
    <div className="flex h-full flex-col bg-bg">
      <TopBar onMenu={() => (window.innerWidth < 768 ? setMobileOpen((o) => !o) : setCollapsed((c) => !c))} onHelp={() => setShortcutsOpen(true)} />
      <OfflineBar />
      <SendPausedBar />
      {canOpenAdmin && <AdminUnlockBar />}
      <div className="flex min-h-0 flex-1">
        <Sidebar collapsed={collapsed} mobileOpen={mobileOpen} onCloseMobile={() => setMobileOpen(false)} />
        <main className="min-w-0 flex-1 pr-4 pb-4 max-md:px-2 max-md:pb-2">
          <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-2xl bg-panel shadow-[0_0_0_1px_var(--line)]">
            <Routes>
              <Route index element={<Navigate to="/inbox" replace />} />
              <Route path="settings/:tab?" element={<SettingsPage />} />
              <Route path="contacts" element={<ContactsPage />} />
              <Route path="outbox" element={<OutboxPage />} />
              <Route path="calendar" element={<CalendarPage />} />
              <Route path="packages" element={<PackagesPage />} />
              <Route path="subscriptions" element={<SubscriptionsPage />} />
              <Route path="all-inboxes" element={<AllInboxes />} />
              <Route path="all-inboxes/:threadId" element={<ThreadView />} />
              <Route path="label/:labelId" element={<ThreadList />} />
              <Route path="label/:labelId/:threadId" element={<ThreadView />} />
              <Route path="search/:q" element={<ThreadList />} />
              <Route path="search/:q/:threadId" element={<ThreadView />} />
              <Route path=":view" element={<ViewGuard element={<ThreadList />} />} />
              <Route path=":view/:threadId" element={<ViewGuard element={<ThreadView />} />} />
            </Routes>
          </div>
        </main>
      </div>
      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      {isListPath(location.pathname) && (
        <button
          onClick={() => compose.open()}
          className="fixed right-[calc(env(safe-area-inset-right)+1rem)] bottom-[calc(env(safe-area-inset-bottom)+1rem)] z-40 flex h-14 items-center gap-3 rounded-2xl bg-accent-soft pr-5 pl-4 text-[15px] font-medium text-fg shadow-float backdrop-blur md:hidden dark:text-accent-ink"
          style={{ backgroundColor: 'color-mix(in srgb, var(--accent) 18%, var(--panel))' }}
        >
          <Pencil className="size-5" aria-hidden /> Compose
        </button>
      )}
    </div>
  );
}

/**
 * Offline: say that what's shown is mail saved on this device, and send
 * anything written meanwhile as soon as the connection is back.
 */
function OfflineBar() {
  const { user } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [online, setOnline] = useState(() => navigator.onLine);
  const [waiting, setWaiting] = useState(() => queuedSends().filter((q) => q.userId === user.id && !q.paused).length);

  useEffect(() => {
    const count = () => setWaiting(queuedSends().filter((q) => q.userId === user.id && !q.paused).length);
    const flush = () =>
      void flushOutbox(user.id, (message, error) => toast(error ? { message, tone: 'error', duration: 9000 } : message)).then(() => {
        count();
        qc.invalidateQueries({ queryKey: ['threads'] });
        qc.invalidateQueries({ queryKey: ['counters'] });
      });
    const up = () => {
      setOnline(true);
      flush();
      qc.invalidateQueries();
    };
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    window.addEventListener('wren:outbox', count);
    window.addEventListener('storage', count);
    flush();
    // A connection that came back without an "online" event (flaky networks).
    const timer = setInterval(() => queuedSends().some((q) => q.userId === user.id && !q.paused) && flush(), 30_000);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
      window.removeEventListener('wren:outbox', count);
      window.removeEventListener('storage', count);
      clearInterval(timer);
    };
  }, [user.id, qc, toast]);

  if (online && !waiting) return null;
  return (
    <div role="status" className="mx-4 mb-2 flex items-center gap-2 rounded-xl bg-panel2 px-3 py-2 text-[13px] max-md:mx-2">
      <CloudOff className="size-4 shrink-0 text-muted" aria-hidden />
      <span className="min-w-0 flex-1">
        {online ? 'Back online.' : 'You’re offline. Showing mail saved on this device.'}
        {waiting > 0 && ` ${waiting === 1 ? '1 message is' : `${waiting} messages are`} waiting to send.`}
      </span>
    </div>
  );
}

/** Sending is paused for this account (unusual activity, or an administrator). */
function SendPausedBar() {
  const { user } = useSession();
  if (!user.sendPaused) return null;
  return (
    <div role="alert" className="mx-4 mb-2 flex items-center gap-2 rounded-xl bg-[color-mix(in_srgb,var(--danger)_10%,var(--panel))] px-3 py-2 text-[13px] max-md:mx-2">
      <OctagonPause className="size-4 shrink-0 text-danger" aria-hidden />
      <span className="min-w-0 flex-1">
        Sending is paused for your account because of unusual activity. You can still read and receive mail. Contact your administrator to turn sending back on.
      </span>
    </div>
  );
}

function ViewGuard({ element }: { element: ReactNode }) {
  const { view } = useParams();
  if (!NAV.some((n) => n.view === view)) return <Navigate to="/inbox" replace />;
  return <>{element}</>;
}

// ── Top bar ─────────────────────────────────────────────────────────────────

function TopBar({ onMenu, onHelp }: { onMenu: () => void; onHelp: () => void }) {
  const { user, instance, isAdmin, isHelpdesk } = useSession();
  const installPrompt = useInstallPrompt();
  const navigate = useNavigate();
  const toast = useToast();
  const accounts = useAccounts().data;
  const others = accounts?.accounts.filter((a) => a.id !== user.id) ?? [];
  // Your own picture under every address you send from, as of its last change.
  const ownAddresses = [user.email, ...user.identities.map((i) => i.address)].join(',');
  useEffect(() => refreshAvatar(ownAddresses.split(','), user.avatarAt ?? 0), [ownAddresses, user.avatarAt]);
  return (
    <header className="flex h-16 shrink-0 items-center gap-2 px-3 max-md:h-14">
      <IconButton label="Main menu" onClick={onMenu} size="lg">
        <MenuIcon className="size-5" />
      </IconButton>
      <button onClick={() => navigate('/inbox')} aria-label={`${instance.name}: go to Inbox`} className="mr-4 flex items-center gap-2.5 max-md:mr-1 md:w-[184px]">
        <LogoMark className="size-9" />
        <span className="truncate text-[20px] font-medium tracking-tight text-fg max-sm:hidden">{instance.name}</span>
      </button>
      <SearchBar />
      <div className="ml-auto flex items-center gap-1 pl-2">
        <IconButton label="Keyboard shortcuts" onClick={onHelp} className="max-sm:hidden">
          <HelpCircle className="size-5" />
        </IconButton>
        <IconButton label="Settings" onClick={() => navigate('/settings')}>
          <Settings className="size-5" />
        </IconButton>
        {(isAdmin || isHelpdesk) && (
          <IconButton label="Admin panel" onClick={() => navigate('/admin')} className="max-sm:hidden">
            <Shield className="size-5" />
          </IconButton>
        )}
        <Menu
          align="right"
          width="w-80"
          trigger={({ onClick }) => (
            <button onClick={onClick} aria-label="Account" className="ml-1 rounded-full p-1 hover:bg-hover">
              <Avatar name={user.name} address={user.email} size={34} />
            </button>
          )}
        >
          {(close) => (
            <div className="px-2 py-2">
              <div className="flex flex-col items-center px-4 pt-3 pb-4 text-center">
                <Avatar name={user.name} address={user.email} size={64} />
                <p className="mt-3 text-base font-medium">Hi, {user.name.split(' ')[0] || user.email}!</p>
                <p className="text-sm text-muted">{user.email}</p>
                {user.identities.length > 1 && <p className="mt-1 text-xs text-faint">+{user.identities.length - 1} more address(es)</p>}
              </div>
              <div className="flex flex-col gap-0.5">
                <MenuRow icon={<Settings className="size-4" />} onClick={() => (close(), navigate('/settings'))}>
                  Settings
                </MenuRow>
                <MenuRow icon={<Users className="size-4" />} onClick={() => (close(), navigate('/contacts'))}>
                  Contacts
                </MenuRow>
                {installPrompt.available && (
                  <MenuRow icon={<Download className="size-4" />} onClick={() => (close(), void installPrompt.install())}>
                    Install app
                  </MenuRow>
                )}
                {(isAdmin || isHelpdesk) && (
                  <MenuRow icon={<Shield className="size-4" />} onClick={() => (close(), navigate('/admin'))}>
                    Admin panel
                  </MenuRow>
                )}
              </div>
              {/* The other accounts signed in on this browser, like Gmail: one tap opens one. */}
              <div className="mt-1.5 flex flex-col gap-0.5 border-t border-line pt-1.5">
                {others.map((a) => (
                  <button
                    key={a.id}
                    onClick={() => (close(), openAccount(a))}
                    className="flex items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-hover"
                    aria-label={`Switch to ${a.email}${a.unread ? `, ${a.unread} unread` : ''}`}
                  >
                    <Avatar name={a.name} address={a.email} size={32} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{a.name || a.email}</span>
                      <span className="block truncate text-xs text-muted">{a.email}</span>
                    </span>
                    {a.unread > 0 && <span className="shrink-0 text-xs font-semibold tabular-nums">{a.unread > 999 ? '999+' : a.unread}</span>}
                  </button>
                ))}
                <MenuRow
                  icon={<UserPlus className="size-4" />}
                  onClick={() => {
                    close();
                    if (accounts && accounts.accounts.length >= accounts.max) toast({ message: `You can be signed in to ${accounts.max} accounts at once on this device. Sign out of one first.`, tone: 'error' });
                    else navigate('/add-account');
                  }}
                >
                  Add another account
                </MenuRow>
                <MenuRow icon={<LogOut className="size-4" />} onClick={() => (close(), void signOut().catch((err) => toast({ message: (err as Error).message, tone: 'error' })))}>
                  {others.length ? 'Sign out of this account' : 'Sign out'}
                </MenuRow>
                {others.length > 0 && (
                  <MenuRow icon={<LogOut className="size-4" />} onClick={() => (close(), void signOut(true).catch((err) => toast({ message: (err as Error).message, tone: 'error' })))}>
                    Sign out of all accounts
                  </MenuRow>
                )}
              </div>
            </div>
          )}
        </Menu>
      </div>
    </header>
  );
}

function MenuRow({ icon, children, onClick }: { icon: ReactNode; children: ReactNode; onClick: () => void }) {
  return (
    <button onClick={onClick} className="flex items-center gap-3 rounded-lg px-3 py-2 text-left text-sm hover:bg-hover">
      <span className="text-muted">{icon}</span>
      {children}
    </button>
  );
}

function searchFromPath(pathname: string) {
  if (!pathname.startsWith('/search/')) return '';
  const encoded = pathname.split('/')[2] ?? '';
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function SearchBar() {
  const navigate = useNavigate();
  const location = useLocation();
  const combined = /^\/all-inboxes(?:\/|$)/.test(location.pathname);
  const filters = new URLSearchParams(location.search);
  const current = combined ? filters.get('q') ?? '' : searchFromPath(location.pathname);
  const [q, setQ] = useState(current);
  const [advanced, setAdvanced] = useState(false);
  const submitted = useRef<{ query: string; combined: boolean } | null>(null);
  useLayoutEffect(() => {
    // Navigation can finish after the user starts typing the next search. Only
    // replace the input for a different navigation (e.g. Back or a saved search).
    const pending = submitted.current;
    submitted.current = null;
    if (pending?.query !== current || pending.combined !== combined) setQ(current);
  }, [current, combined]);

  const go = (query: string) => {
    const t = query.trim();
    if (!t && !combined) return;
    submitted.current = t === current ? null : { query: t, combined };
    setQ(t);
    if (combined) {
      if (t) filters.set('q', t);
      else filters.delete('q');
      navigate({ pathname: '/all-inboxes', search: filters.toString() });
    } else navigate(`/search/${encodeURIComponent(t)}`);
  };

  return (
    <div className="relative max-w-[720px] min-w-0 flex-1">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          go(q);
          (document.activeElement as HTMLElement | null)?.blur();
        }}
        className="flex h-12 items-center rounded-full bg-panel2 transition-colors focus-within:bg-panel focus-within:shadow-panel max-md:h-11"
      >
        <IconButton label="Search" type="submit" className="ml-1">
          <Search className="size-5" />
        </IconButton>
        <input
          id="wren-search"
          data-current-query={current}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && (e.target as HTMLInputElement).blur()}
          placeholder={combined ? 'Search across accounts' : 'Search mail'}
          className="h-full min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-muted"
        />
        {q && (
          <IconButton
            label="Clear search"
            type="button"
            onClick={() => {
              setQ('');
              if (combined) go('');
              else if (current) navigate('/inbox');
            }}
          >
            <X className="size-5" />
          </IconButton>
        )}
        <IconButton label="Show search options" aria-controls="wren-search-options" aria-expanded={advanced} type="button" className="mr-1" onClick={() => setAdvanced((a) => !a)}>
          <SlidersHorizontal className="size-5" />
        </IconButton>
      </form>
      {advanced && <AdvancedSearch initial={q} combined={combined} onClose={() => setAdvanced(false)} onSearch={(query) => (setAdvanced(false), go(query))} />}
    </div>
  );
}

function AdvancedSearch({ initial, combined, onClose, onSearch }: { initial: string; combined: boolean; onClose: () => void; onSearch: (q: string) => void }) {
  const [fields, setFields] = useState(() => searchFields(initial));
  const navigate = useNavigate();
  const { current } = useMailbox();
  const ref = useRef<HTMLFormElement>(null);
  const query = buildSearchQuery(fields);
  const criteria = filterFromSearch(query);
  const tooMany = searchTokens(query).length > 24;
  const canCreateFilter = !combined && !current;

  useEffect(() => {
    const outside = (e: MouseEvent) => {
      if (e.target instanceof Element && !ref.current?.contains(e.target) && !e.target.closest('[aria-controls="wren-search-options"]')) onClose();
    };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [onClose]);

  const input = (name: 'from' | 'to' | 'subject' | 'words' | 'without' | 'filename' | 'deliveredto' | 'other', label: string) => (
    <Field label={label}>
      <Input value={fields[name]} onChange={(e) => setFields({ ...fields, [name]: e.target.value })} />
    </Field>
  );
  const select = (name: 'within' | 'folder' | 'category', label: string, placeholder: string, choices: Record<string, string>) => (
    <Field label={label}>
      <Select value={fields[name]} onChange={(e) => setFields({ ...fields, [name]: e.target.value })}>
        <option value="">{placeholder}</option>
        {Object.entries(choices).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
      </Select>
    </Field>
  );

  return (
    <form
      ref={ref}
      id="wren-search-options"
      aria-label="Search options"
      className="animate-pop absolute top-full right-0 left-0 z-40 mt-1 max-h-[calc(100dvh-5rem)] overflow-y-auto rounded-2xl border border-line bg-panel p-5 shadow-float max-lg:fixed max-lg:inset-x-3 max-lg:top-16 max-lg:mx-auto max-lg:max-w-xl"
      onSubmit={(e) => {
        e.preventDefault();
        if (!tooMany) onSearch(query);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className="grid grid-cols-2 gap-x-4 gap-y-2 max-sm:grid-cols-1">
        {input('from', 'From')}
        {input('to', 'To')}
        {input('subject', 'Subject')}
        {input('deliveredto', 'Delivered to')}
        {input('words', 'Has the words')}
        {input('without', "Doesn't have")}
        {input('filename', 'Attachment filename')}
        {select('category', 'Category', 'Any category', searchCategories)}
        {select('within', 'Date within', 'Any time', searchSpans)}
        {select('folder', 'Search', 'All Mail', searchFolders)}
        {initial && <div className="col-span-full">{input('other', 'Other search terms')}</div>}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 text-sm">
        <label className="flex items-center gap-1">
          <Checkbox checked={fields.hasAttachment} onChange={(hasAttachment) => setFields({ ...fields, hasAttachment })} label="Has attachment" />
          Has attachment
        </label>
        <label className="flex items-center gap-1">
          <Checkbox checked={fields.hasPackage} onChange={(hasPackage) => setFields({ ...fields, hasPackage })} label="Has package" />
          Has package
        </label>
      </div>
      {tooMany ? (
        <p role="alert" className="mt-2 text-sm text-danger">Limit your search to 24 terms.</p>
      ) : canCreateFilter && !criteria && (
        <p role="status" className="mt-2 text-sm text-muted">Filters can’t use all these search terms. Use From, To, Subject, a single word or phrase, excluded words and Has attachment.</p>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        {canCreateFilter && (
          <Button
            type="button"
            variant="ghost"
            disabled={tooMany || !criteria}
            onClick={() => {
              if (!criteria) return;
              onClose();
              navigate('/settings/filters', { state: { newFilter: criteria } });
            }}
          >
            Create filter
          </Button>
        )}
        <Button type="submit" variant="primary" disabled={tooMany}>Search</Button>
      </div>
    </form>
  );
}

// ── Sidebar ─────────────────────────────────────────────────────────────────

/** Switch between the person's own mailbox and shared mailboxes they belong to. */
function MailboxSwitcher({ wide }: { wide: boolean }) {
  const { user } = useSession();
  const { current, mailboxes, switchTo } = useMailbox();
  if (!mailboxes.length) return null;
  const totalShared = mailboxes.reduce((n, b) => n + (b.id === current?.id ? 0 : b.unread), 0);
  return (
    <div className={cx('mb-3', wide ? 'pl-2' : '')}>
      <Menu
        width="w-72"
        trigger={({ onClick, open }) => (
          <button
            onClick={onClick}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={`Mailbox: ${current ? current.address : user.email}. Switch mailbox`}
            title={current ? current.address : user.email}
            className={cx(
              'flex items-center gap-2 rounded-xl border text-left text-sm transition-colors hover:bg-hover',
              current ? 'border-accent bg-accent-softer' : 'border-line',
              wide ? 'w-full px-3 py-2' : 'size-12 justify-center',
            )}
          >
            <Inbox className={cx('size-[18px] shrink-0', current ? 'text-accent-ink' : 'text-muted')} aria-hidden />
            {wide && (
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{current ? current.name : 'My mailbox'}</span>
                <span className="block truncate text-xs text-muted">{current ? current.address : user.email}</span>
              </span>
            )}
            {wide && totalShared > 0 && <span className="rounded-full bg-accent px-1.5 text-[11px] leading-[18px] font-semibold text-accent-fg">{totalShared}</span>}
            {wide && <ChevronDown className="size-4 shrink-0 text-muted" aria-hidden />}
          </button>
        )}
      >
        {(close) => (
          <div role="menu" aria-label="Mailboxes" className="py-1">
            {[{ id: null as number | null, name: 'My mailbox', address: user.email, unread: 0 }, ...mailboxes].map((b) => (
              <button
                key={b.id ?? 'me'}
                role="menuitemradio"
                aria-checked={(current?.id ?? null) === b.id}
                onClick={() => {
                  close();
                  switchTo(b.id);
                }}
                className="flex w-full items-center gap-3 px-4 py-2 text-left text-sm hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
              >
                <span className="flex size-4 items-center justify-center">{(current?.id ?? null) === b.id && <Check className="size-4 text-accent-ink" />}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{b.name}</span>
                  <span className="block truncate text-xs text-muted">{b.address}</span>
                </span>
                {b.unread > 0 && <span className="text-xs font-semibold">{b.unread}</span>}
              </button>
            ))}
          </div>
        )}
      </Menu>
    </div>
  );
}

function Sidebar({ collapsed, mobileOpen, onCloseMobile }: { collapsed: boolean; mobileOpen: boolean; onCloseMobile: () => void }) {
  const compose = useCompose();
  const counters = useCounters();
  const { prefs } = useSession();
  const labels = useLabels();
  const searches = useSavedSearches();
  const [labelDialog, setLabelDialog] = useState<Partial<Label> | null>(null);
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const c = counters.data;
  // Several accounts signed in here (and this tab showing its own mail, not a shared mailbox): All Inboxes.
  const accounts = useAccounts().data?.accounts ?? [];
  const inShared = !!useMailbox().current;
  const several = accounts.length > 1 && !inShared;
  const allUnread = accounts.reduce((n, a) => n + a.unread, 0);

  const fmtCount = (n: number | undefined) => (n ? (n > 9999 ? '9,999+' : n.toLocaleString()) : '');

  /** The folder list: in the desktop sidebar, or in the phone menu (`drawer`), which has bigger, inset pills. */
  const nav = (drawer: boolean) => {
  const wide = drawer || !collapsed;
  const item = drawer ? 'mx-3 h-12 rounded-full px-4 text-[15px]' : wide ? 'h-8 rounded-r-full pr-3 pl-6' : 'mb-1 size-8 justify-center rounded-full';
  const heading = drawer ? 'pr-4 pl-7' : 'pr-1 pl-6';
  return (
    <nav aria-label="Mail folders" className={cx('flex h-full flex-col overflow-y-auto pb-6', drawer ? 'w-[min(20rem,86vw)]' : wide ? 'w-64 pr-3' : 'w-[72px] items-center')}>
      <div className={cx('pt-2 pb-4', drawer ? 'px-4' : wide ? 'pl-2' : '')}>
        <button
          onClick={() => compose.open()}
          className={cx(
            'flex h-14 items-center gap-3 rounded-2xl bg-accent-soft text-[15px] font-medium text-fg shadow-sm transition-shadow hover:shadow-panel dark:text-accent-ink',
            wide ? 'pr-6 pl-5' : 'w-14 justify-center',
          )}
          title="Compose"
        >
          <Pencil className="size-5" />
          {wide && 'Compose'}
        </button>
      </div>
      <div className={drawer ? 'px-2' : ''}>
        <MailboxSwitcher wide={wide} />
      </div>
      {several && (
        <NavLink
          to="/all-inboxes"
          title="All Inboxes"
          className={({ isActive }) => cx('group flex shrink-0 items-center gap-4 text-sm transition-colors', item, isActive ? 'bg-sel font-semibold text-fg' : 'text-fg hover:bg-hover')}
        >
          <Layers className="size-[18px]" />
          {wide && <span className="flex-1 truncate">All Inboxes</span>}
          {wide && allUnread > 0 && (
            <span className="text-xs font-bold">
              {fmtCount(allUnread)}
              <span className="sr-only"> unread</span>
            </span>
          )}
        </NavLink>
      )}
      {NAV.map((n) => {
        const count = (n.count && c ? (n.view === 'inbox' ? inboxCount(c, prefs.inboxTabs) : c[n.count]) : 0) ?? 0;
        return (
          <NavLink
            key={n.view}
            to={`/${n.view}`}
            title={n.label}
            className={({ isActive }) =>
              cx(
                'group flex shrink-0 items-center gap-4 text-sm transition-colors',
                item,
                isActive ? 'bg-sel font-semibold text-fg' : 'text-fg hover:bg-hover',
              )
            }
          >
            <span className="relative">
              {n.icon}
              {!wide && count > 0 && n.countStyle === 'bold' && <span className="absolute -top-1 -right-1.5 size-2 rounded-full bg-danger" />}
            </span>
            {wide && <span className="flex-1 truncate">{n.label}</span>}
            {wide && count > 0 && (
              <span className={cx('text-xs', n.countStyle === 'bold' ? 'font-bold' : 'text-muted')}>
                {fmtCount(count)}
                <span className="sr-only">{n.countStyle === 'bold' ? ' unread' : ''}</span>
              </span>
            )}
          </NavLink>
        );
      })}
      {PAGES.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          title={n.title}
          className={({ isActive }) => cx('group flex shrink-0 items-center gap-4 text-sm transition-colors', item, isActive ? 'bg-sel font-semibold text-fg' : 'text-fg hover:bg-hover')}
        >
          {n.icon}
          {wide && <span className="flex-1 truncate">{n.label}</span>}
        </NavLink>
      ))}

      <div className={cx('mt-5 flex items-center', wide ? `justify-between ${heading}` : 'justify-center')}>
        {wide && <span className="text-[15px] font-medium">Labels</span>}
        <IconButton label="Create new label" size="sm" onClick={() => setLabelDialog({ name: '', color: LABEL_COLORS[6] })}>
          <Plus className="size-4" />
        </IconButton>
      </div>
      {(labels.data ?? []).map((l) => {
        const unread = c?.labels.find((x) => x.id === l.id)?.unread ?? 0;
        return (
          <NavLink
            key={l.id}
            to={`/label/${l.id}`}
            title={l.name}
            className={({ isActive }) =>
              cx(
                'group flex shrink-0 items-center gap-4 text-sm',
                drawer ? item : wide ? 'h-8 rounded-r-full pr-1 pl-6' : item,
                isActive ? 'bg-sel font-semibold' : 'hover:bg-hover',
              )
            }
          >
            <Tag className="size-[18px] shrink-0" style={{ color: l.color, fill: `${l.color}33` }} />
            {wide && <span className={cx('flex-1 truncate', unread > 0 && 'font-semibold')}>{l.name}</span>}
            {wide && unread > 0 && <span className="text-xs font-semibold group-hover:hidden">{unread}</span>}
            {wide && (
              <span className="hidden group-hover:inline-flex" onClick={(e) => e.preventDefault()}>
                <Menu
                  align="right"
                  trigger={({ onClick }) => (
                    <IconButton label="Label options" size="sm" onClick={onClick} className="size-7">
                      <MoreVertical className="size-4" />
                    </IconButton>
                  )}
                  items={[
                    { label: 'Edit', onClick: () => setLabelDialog(l) },
                    {
                      label: 'Remove label',
                      danger: true,
                      onClick: async () => {
                        if (!window.confirm(`Delete the label “${l.name}”? Conversations keep their other labels.`)) return;
                        await api.del(`/api/labels/${l.id}`);
                        qc.invalidateQueries({ queryKey: ['labels'] });
                        toast(`Label “${l.name}” deleted`);
                        navigate('/inbox');
                      },
                    },
                  ]}
                />
              </span>
            )}
          </NavLink>
        );
      })}

      {(searches.data?.length ?? 0) > 0 && (
        <>
          <div className={cx('mt-5 flex items-center', wide ? heading : 'justify-center')}>
            {wide ? <span className="text-[15px] font-medium">Saved searches</span> : <span className="h-px w-8 bg-line" aria-hidden />}
          </div>
          {searches.data!.map((sv) => (
            <NavLink
              key={sv.id}
              to={`/search/${encodeURIComponent(sv.query)}`}
              title={`${sv.name}: ${sv.query}`}
              className={({ isActive }) =>
                cx('group flex shrink-0 items-center gap-4 text-sm', drawer ? item : wide ? 'h-8 rounded-r-full pr-1 pl-6' : item, isActive ? 'bg-sel font-semibold' : 'hover:bg-hover')
              }
            >
              <SearchCheck className="size-[18px] shrink-0 text-muted" aria-hidden />
              {wide && <span className="flex-1 truncate">{sv.name}</span>}
              {wide && (
                <span className="hidden group-hover:inline-flex group-focus-within:inline-flex" onClick={(e) => e.preventDefault()}>
                  <Menu
                    align="right"
                    trigger={({ onClick }) => (
                      <IconButton label={`Options for ${sv.name}`} size="sm" onClick={onClick} className="size-7">
                        <MoreVertical className="size-4" />
                      </IconButton>
                    )}
                    items={[
                      {
                        label: 'Rename',
                        onClick: async () => {
                          const name = window.prompt('Name this search', sv.name)?.trim();
                          if (!name || name === sv.name) return;
                          await api.put(`/api/me/saved-searches/${sv.id}`, { name });
                          qc.invalidateQueries({ queryKey: ['me', 'saved-searches'] });
                        },
                      },
                      {
                        label: 'Remove',
                        danger: true,
                        onClick: async () => {
                          await api.del(`/api/me/saved-searches/${sv.id}`);
                          qc.invalidateQueries({ queryKey: ['me', 'saved-searches'] });
                          toast(`“${sv.name}” removed`);
                        },
                      },
                    ]}
                  />
                </span>
              )}
            </NavLink>
          ))}
        </>
      )}
    </nav>
  );
  };

  return (
    <>
      <aside className="shrink-0 max-md:hidden">{nav(false)}</aside>
      {mobileOpen && <MobileDrawer onClose={onCloseMobile}>{nav(true)}</MobileDrawer>}
      <LabelDialog label={labelDialog} onClose={() => setLabelDialog(null)} />
    </>
  );
}

function MobileDrawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(true, ref, onClose);
  return (
    <div className="fixed inset-0 z-50 md:hidden" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40" />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="Main menu"
        tabIndex={-1}
        className="animate-drawer-in absolute top-0 bottom-0 left-0 overflow-hidden rounded-r-[28px] bg-bg pt-[calc(env(safe-area-inset-top)+0.75rem)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] shadow-float outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}

/** "Save this search" for the current search results. */
export function SaveSearchButton({ query }: { query: string }) {
  const searches = useSavedSearches();
  const qc = useQueryClient();
  const toast = useToast();
  const saved = searches.data?.find((s) => s.query === query);
  if (saved) return <span className="text-xs text-muted">Saved as “{saved.name}”</span>;
  return (
    <Button
      size="sm"
      variant="ghost"
      icon={<BookmarkPlus className="size-4" />}
      onClick={async () => {
        const name = window.prompt('Name this search', query.length > 40 ? `${query.slice(0, 40)}…` : query)?.trim();
        if (!name) return;
        try {
          await api.post('/api/me/saved-searches', { name, query });
          qc.invalidateQueries({ queryKey: ['me', 'saved-searches'] });
          toast(`Saved. Find “${name}” in the sidebar.`);
        } catch (err) {
          toast({ message: (err as Error).message, tone: 'error' });
        }
      }}
    >
      Save search
    </Button>
  );
}

export function LabelDialog({ label, onClose, onCreated }: { label: Partial<Label> | null; onClose: () => void; onCreated?: (l: Label) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState('');
  const [color, setColor] = useState(LABEL_COLORS[6]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (label) {
      setName(label.name ?? '');
      setColor(label.color ?? LABEL_COLORS[6]);
    }
  }, [label]);
  const save = async () => {
    setBusy(true);
    try {
      if (label?.id) await api.put(`/api/labels/${label.id}`, { name, color });
      else {
        const created = await api.post<Label>('/api/labels', { name, color });
        onCreated?.(created);
      }
      qc.invalidateQueries({ queryKey: ['labels'] });
      onClose();
    } catch (err) {
      toast({ message: (err as Error).message, tone: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={!!label}
      onClose={onClose}
      title={label?.id ? 'Edit label' : 'New label'}
      width="max-w-md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!name.trim()} onClick={save}>
            {label?.id ? 'Save' : 'Create'}
          </Button>
        </>
      }
    >
      <Field label="Label name">
        <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus onKeyDown={(e) => e.key === 'Enter' && name.trim() && save()} />
      </Field>
      <div className="mt-4">
        <span className="mb-2 block text-[13px] font-medium">Colour</span>
        <div className="flex flex-wrap gap-2">
          {LABEL_COLORS.map((c) => (
            <button
              key={c}
              aria-label={c}
              onClick={() => setColor(c)}
              className={cx('size-7 rounded-full ring-offset-2 ring-offset-panel', color === c && 'ring-2 ring-fg')}
              style={{ background: c }}
            />
          ))}
        </div>
      </div>
    </Modal>
  );
}

function ShortcutsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const groups: [string, [string, string][]][] = [
    [
      'Navigation',
      [
        ['g then i', 'Go to Inbox'],
        ['g then s', 'Go to Starred'],
        ['g then t', 'Go to Sent'],
        ['g then d', 'Go to Drafts'],
        ['g then a', 'Go to All Mail'],
        ['g then c', 'Go to Contacts'],
        ['/', 'Search'],
        ['j / k', 'Older / newer conversation'],
        ['o or Enter', 'Open conversation'],
        ['u', 'Back to list'],
      ],
    ],
    [
      'Actions',
      [
        ['c', 'Compose'],
        ['r', 'Reply'],
        ['a', 'Reply all'],
        ['f', 'Forward'],
        ['e', 'Archive'],
        ['#', 'Delete'],
        ['!', 'Report spam'],
        ['s', 'Star / unstar'],
        ['x', 'Select conversation'],
        ['Shift + i', 'Mark as read'],
        ['Shift + u', 'Mark as unread'],
        ['⌘/Ctrl + Enter', 'Send message'],
        ['?', 'Show shortcuts'],
      ],
    ],
  ];
  return (
    <Modal open={open} onClose={onClose} title="Keyboard shortcuts" width="max-w-2xl">
      <div className="grid gap-8 pb-3 sm:grid-cols-2">
        {groups.map(([title, items]) => (
          <div key={title}>
            <h3 className="mb-2 text-xs font-semibold tracking-wider text-muted uppercase">{title}</h3>
            <dl className="space-y-1.5">
              {items.map(([k, d]) => (
                <div key={k} className="flex items-center justify-between gap-4 text-sm">
                  <dt>{d}</dt>
                  <dd className="flex gap-1">
                    {k.split(' ').map((part, i) =>
                      ['then', 'or', '/', '+'].includes(part) ? (
                        <span key={i} className="text-xs text-faint">
                          {part}
                        </span>
                      ) : (
                        <Kbd key={i}>{part}</Kbd>
                      ),
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
    </Modal>
  );
}
