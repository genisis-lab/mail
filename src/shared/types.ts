// Types shared by the server and the web client.

export interface Addr {
  address: string;
  name?: string;
}

/** helpdesk: account support in the admin panel. Stored as role 'user' with users.helpdesk = 1. */
export type Role = 'owner' | 'admin' | 'helpdesk' | 'user';
export type Folder = 'inbox' | 'sent' | 'drafts' | 'archive' | 'spam' | 'trash';

/** Virtual mailbox views shown in the sidebar. */
export type View =
  | 'inbox'
  | 'starred'
  | 'snoozed'
  | 'important'
  | 'sent'
  | 'waiting'
  | 'scheduled'
  | 'drafts'
  | 'all'
  | 'spam'
  | 'trash';

export interface VacationPrefs {
  enabled: boolean;
  subject: string;
  message: string;
  startAt: number | null;
  endAt: number | null;
  contactsOnly: boolean;
}

export interface ForwardingPrefs {
  enabled: boolean;
  to: string;
  /** What to do with the local copy after forwarding. */
  keep: 'inbox' | 'archive' | 'read' | 'trash';
}

export type SwipeAction = 'archive' | 'trash' | 'read' | 'none';

export interface UserPrefs {
  theme: 'system' | 'light' | 'dark';
  density: 'comfortable' | 'compact';
  signature: string;
  /** Per-address signatures (From address → HTML); falls back to `signature`. */
  signatures: Record<string, string>;
  swipeLeft: SwipeAction;
  swipeRight: SwipeAction;
  /** Show a notification for new mail while the app is open in a background tab. */
  notifications: boolean;
  signatureOnReplies: boolean;
  showImages: 'ask' | 'always';
  undoSendSeconds: number;
  pageSize: number;
  keyboardShortcuts: boolean;
  defaultFrom: string;
  readingPane: boolean;
  /** Split the inbox into Primary, Updates and Promotions. */
  inboxTabs: boolean;
  /** Email me when my account is signed in to from a new device. */
  signInAlerts: boolean;
  /** Show senders' Gravatars and verified brand logos (people on this server always show theirs). */
  senderPictures: boolean;
  vacation: VacationPrefs;
  forwarding: ForwardingPrefs;
}

export const DEFAULT_PREFS: UserPrefs = {
  theme: 'system',
  density: 'comfortable',
  signature: '',
  signatures: {},
  swipeLeft: 'archive',
  swipeRight: 'read',
  notifications: false,
  signatureOnReplies: true,
  showImages: 'ask',
  undoSendSeconds: 5,
  pageSize: 50,
  keyboardShortcuts: true,
  defaultFrom: '',
  readingPane: false,
  inboxTabs: true,
  signInAlerts: true,
  senderPictures: true,
  vacation: { enabled: false, subject: '', message: '', startAt: null, endAt: null, contactsOnly: false },
  forwarding: { enabled: false, to: '', keep: 'inbox' },
};

export interface SessionUser {
  id: number;
  email: string;
  name: string;
  role: Role;
  totpEnabled: boolean;
  prefs: UserPrefs;
  identities: Identity[];
  mustSetup2fa: boolean;
  /** An administrator asked for a new password before anything else. */
  mustChangePassword: boolean;
  hasAvatar: boolean;
  /** When the profile picture last changed (for fetching the new one). */
  avatarAt: number | null;
  /** Sending is paused (unusual activity, or an administrator): sends are refused until an admin resumes it. */
  sendPaused?: boolean;
  /** Bytes of mail stored, and the most allowed. */
  storage?: { used: number; limit: number };
}

export interface Identity {
  address: string;
  name: string;
  kind: 'mailbox' | 'alias' | 'group';
}

export interface Label {
  id: number;
  name: string;
  color: string;
  unread?: number;
  total?: number;
}

/** Inbox tab. */
export type Category = 'primary' | 'updates' | 'promotions';

/** Where a package is, as its shipping mail tells it. */
export type ParcelStatus = 'ordered' | 'shipped' | 'in_transit' | 'out_for_delivery' | 'delivered' | 'delayed' | 'ready_for_pickup' | 'cancelled' | 'returned';

/** A package from shipping mail, put together from every email about it (Gmail's order card). */
export interface Parcel {
  /** The message the card was found in. */
  messageId: number;
  status: ParcelStatus | null;
  /** When the status was reported: the date of that email. */
  statusAt: number;
  /** Expected delivery day (UTC midnight), while it's on its way. */
  eta: number | null;
  /** The shop ("Macy’s"), or the sender's name. */
  merchant: string | null;
  carrier: string | null;
  tracking: string | null;
  order: string | null;
  /** The first item's name ("Warner's Women's No Pinching…"). */
  item: string | null;
  /** How many items, when an email says. */
  items: number | null;
  /** The item's picture (https), from the shop's order markup. */
  image: string | null;
  /** The same picture through Wren's image proxy (no tracking), when the server proxies pictures. */
  imageUrl?: string | null;
  /** The shop's page for the order (opens the shop's app on a phone that has it). */
  orderUrl: string | null;
  /** The carrier's tracking page. */
  trackUrl: string | null;
  /** How many emails this was put together from. */
  emails: number;
}

export interface ThreadSummary {
  teamLabel?: string;
  /** The server ordering includes returned snoozes and reminders. */
  sortDate?: number;
  pinned?: boolean;
  followUpAt?: number | null;
  id: number;
  subject: string;
  snippet: string;
  participants: { name: string; address: string; unread: boolean; me: boolean }[];
  count: number;
  unread: boolean;
  starred: boolean;
  important: boolean;
  hasAttachments: boolean;
  date: number;
  labels: number[];
  folders: Folder[];
  hasDraft: boolean;
  status?: string;
  sendAt?: number | null;
  snoozedUntil?: number | null;
  /** The inbox tab of the latest message. */
  category?: Category;
  /** The alias or other address of the user's that the latest incoming message was sent to, when it isn't their main one. */
  via?: string | null;
  /** A one-time code in recent incoming mail ("980708"), for a one-tap copy. */
  code?: string | null;
  /** New replies skip the inbox. */
  muted?: boolean;
  /** Back in the inbox because nobody replied: when the message waiting for an answer was sent. */
  nudge?: { sentAt: number } | null;
  /** A package the conversation is about: where it is. */
  parcel?: Pick<Parcel, 'status' | 'statusAt' | 'eta'> | null;
}

export interface AttachmentInfo {
  id: number;
  filename: string;
  contentType: string;
  size: number;
  contentId: string | null;
  inline: boolean;
}

export interface MessageDetail {
  draftFollowUpAt?: number | null;
  /** In a shared mailbox: the teammate who sent this message. */
  sentBy?: { name: string; email: string } | null;
  id: number;
  threadId: number;
  folder: Folder;
  direction: 'in' | 'out';
  messageId: string | null;
  from: Addr;
  to: Addr[];
  cc: Addr[];
  bcc: Addr[];
  replyTo: string | null;
  subject: string;
  snippet: string;
  text: string | null;
  html: string | null;
  date: number;
  size: number;
  isRead: boolean;
  isStarred: boolean;
  isImportant: boolean;
  status: string;
  sendAt: number | null;
  recurrence?: 'daily' | 'weekly' | 'monthly' | null;
  lastError: string | null;
  labels: number[];
  attachments: AttachmentInfo[];
  spamScore: number | null;
  authResults: Record<string, string> | null;
  inReplyTo: string | null;
  references: string;
  identity: string | null;
  /** Incoming mail: the address of the user's it was delivered to (alias, group, catch-all…). */
  deliveredTo?: string | null;
  category?: Category;
  /** The sender offers an unsubscribe link or address (List-Unsubscribe). */
  canUnsubscribe?: boolean;
  /** The user already unsubscribed from this sender. */
  unsubscribed?: boolean;
  /** Carries a calendar invitation (or reply, or cancellation). */
  hasInvite?: boolean;
  /** The answer sent to the invitation from Wren: ACCEPTED, TENTATIVE or DECLINED. */
  rsvp?: string | null;
  /** A one-time code found in the message ("980708"). */
  code?: string | null;
  /** Claims to be from one of this server's domains but failed every authentication check. */
  spoofWarning?: boolean;
  /** Remote pictures in the HTML and their image-proxy signatures ({url: sig}); loaded through /api/img/. */
  images?: Record<string, string>;
  /** Goes out as a private link that works for `days`; expiresAt is set once it has gone out. */
  privateLink?: { days: number; expiresAt: number | null } | null;
  /** The browser should sign this draft when it is sent. */
  pgpSign?: boolean;
}

/** A package on the Packages page: the card, and the conversation it's from. */
export type PackageItem = Parcel & { threadId: number };

/** An event on the Calendar page: one the person added, or one from an invitation in their mail. */
export interface CalendarItem {
  /** The person's own event; null for an invitation. */
  id: number | null;
  title: string;
  /** Start and (exclusive) end in ms; all-day events run from UTC midnight of the first day to UTC midnight after the last. */
  start: number;
  end: number;
  allDay: boolean;
  location: string;
  notes: string;
  /** From an invitation: its newest email, the answer given, and whether it was cancelled. */
  invite: { messageId: number; threadId: number; answer: 'ACCEPTED' | 'TENTATIVE' | 'DECLINED' | null; cancelled: boolean; recurring: boolean } | null;
}

/** A sender of newsletters or other list mail, for Manage subscriptions. */
export interface Subscription {
  sender: string;
  name: string;
  /** Emails in the last 30 days, and in the last 6 months. */
  recent: number;
  total: number;
  lastAt: number;
  /** The newest of its emails (the one Unsubscribe uses). */
  messageId: number;
  /** When the user unsubscribed, if they did. */
  unsubscribedAt: number | null;
}

export interface ThreadDetail {
  pinned?: boolean;
  id: number;
  subject: string;
  messages: MessageDetail[];
  /** New replies skip the inbox. */
  muted?: boolean;
  /** "Remind me if no reply": when, if nobody has answered by then. */
  followUpAt?: number | null;
  /** Nobody replied in time; the conversation is back in the inbox. */
  nudged?: boolean;
  /** A package the conversation is about (shipping mail), for the order card. */
  parcel?: Parcel | null;
}

export interface FilterCriteria {
  from?: string;
  to?: string;
  subject?: string;
  hasWords?: string;
  doesNotHave?: string;
  hasAttachment?: boolean;
}

export interface FilterActions {
  skipInbox?: boolean;
  markRead?: boolean;
  star?: boolean;
  important?: boolean;
  labelId?: number | null;
  forwardTo?: string;
  trash?: boolean;
  neverSpam?: boolean;
  alwaysSpam?: boolean;
}

export interface ProviderFieldDef {
  key: string;
  label: string;
  type: 'text' | 'password' | 'number' | 'select' | 'boolean' | 'textarea' | 'url';
  required?: boolean;
  placeholder?: string;
  help?: string;
  options?: { value: string; label: string }[];
  default?: string | number | boolean;
  /** Field relates to inbound webhooks only. */
  inbound?: boolean;
}

export interface ProviderTypeInfo {
  type: string;
  name: string;
  description: string;
  website: string;
  outbound: boolean;
  inbound: boolean;
  rawMime: boolean;
  fields: ProviderFieldDef[];
  spfInclude?: string;
  dkimSelectors?: string[];
  inboundSetup?: string;
  /** How to turn on delivery status (bounces, complaints) for this provider. */
  eventsSetup?: string;
  /** Delivery status arrives at the provider's webhook URL (otherwise, by bounce email). */
  eventsWebhook?: boolean;
  outboundSetup?: string;
  category: 'api' | 'smtp' | 'self-hosted' | 'inbound' | 'other';
  /** Shown first and marked as recommended. */
  recommended?: boolean;
  /** Receiving happens outside the provider (e.g. "Email Routing"). */
  inboundVia?: string;
  /** Quick-fill values (e.g. SMTP host presets). */
  presets?: { label: string; values: Record<string, string | number | boolean> }[];
}
