# Mail apps (JMAP)

Wren speaks [JMAP](https://jmap.io), the modern open protocol for mail apps
(RFC 8620 and RFC 8621). It runs over HTTPS, so it works on Cloudflare Workers, where
IMAP can't (Workers don't accept raw TCP connections). Apps that only speak IMAP, such
as Apple Mail, Outlook or the Gmail app, can't connect.

## Turning it on

Mail apps are off until an admin turns them on: **Admin → Settings & policies →
Security → Let people use mail apps (JMAP)**. That turns them on for everyone. Turning
it off again locks every app out at once (their app passwords stay, and work again if
it's turned back on).

To leave one person out, open their page in **Admin → Users** and turn off **Allow mail
apps**. Their app passwords stop working right away, any push to their apps stops, and
they can't create new ones; everyone else is unaffected. The Users list marks them
"mail apps off". Turn it back on and their existing app passwords work again.

## Connecting an app

Wren has its own Mac app, which works this way: see [Wren for Mac](https://github.com/genisis-lab/wren-mac).

1. In Wren, open **Settings → Security → Mail apps** and create an app password, one
   per app or device.
2. In the app, enter:
   - **Server:** your Wren address, such as `https://mail.example.com` (apps find the
     rest at `/.well-known/jmap`; some ask for the session URL,
     `https://mail.example.com/jmap/session`)
   - **Username:** your email address (any of your own addresses works)
   - **Password:** the app password

Your account password never works in a mail app. An app password can only reach your
mail (not your account settings), works even with two-step sign-in on, and can be
revoked on its own from the same page. API keys for the HTTP send API can't be used as
app passwords, and app passwords can't be used with the send API.

## What apps see

| Wren | In a mail app |
|---|---|
| Inbox, Archive, Drafts, Sent, Spam, Trash | Mailboxes with the matching roles (`junk` for Spam) |
| Snoozed | A Snoozed mailbox (role `snoozed`): snoozed mail shows there instead of Inbox or Archive until it wakes |
| Labels | Mailboxes without a role. An email can be in one folder (or Snoozed) plus any number of labels. |
| Shared mailboxes you belong to | More accounts in the app, next to your own |
| Read, starred, important | The `$seen`, `$flagged` and `$important` keywords |
| Other keywords (`$answered`, `$forwarded`, your own) | Kept as they are; Wren marks the original `$answered` when you reply |
| Conversations | Threads |
| Search | `Email/query` filters: text, from, to, cc, bcc, subject, body, dates, sizes, keywords, attachments |
| Scheduled send | `EmailSubmission` held with `HOLDUNTIL` or `HOLDFOR` (FUTURERELEASE) |
| Out-of-office reply | `VacationResponse` |
| Storage used and allowed | `Quota` (RFC 9425) |
| Your addresses and signatures | `Identity`: change your name and each address's signature; addresses come from an admin |
| Contacts | JMAP Contacts (RFC 9610): a `contacts` address book (the ones you saved) and `recent` (people you've written to) |
| Calendar invitations, private links, PGP keys | Wren's own extension (below) |

Apps can read mail, search, flag and move it, manage labels, write drafts with
attachments, send (now or later), snooze, and import messages. Changes made anywhere
(in the web app, by a filter, by another app) reach every app through `/changes` and
push.

**Shared mailboxes.** Each shared mailbox you're a member of is another account in the
session (`isPersonal: false`), with its own mail, labels, changes and push. Sending from
it works as in the web app: from the shared mailbox's own addresses, and only if an admin
lets you send from it (otherwise you can read and write drafts, and sending is refused
with `forbiddenToSend`); Wren records who sent each message. Shared mailboxes have no
quota or vacation reply of their own in apps. When an admin removes you, the account
disappears from the session and every request, download, upload and push for it stops
right away.

**Scheduled send.** Apps that support FUTURERELEASE (the session's `maxDelayedSend` and
`submissionExtensions`) can hold a message up to a year ahead with `HOLDUNTIL` or
`HOLDFOR` on the envelope's `mailFrom`. It goes into Wren's scheduled-send queue, shows in
the web app's Scheduled folder (and in Sent in apps), and its submission is `pending` until
it goes out. Cancelling it from the app (`undoStatus: "canceled"`) or the web app turns it
back into a draft. Sends without a hold go out right away, as before. (The web app has no
upper limit on how far ahead you schedule; apps need a number, so it's a year.)

**Snooze.** Snoozed mail is in the Snoozed mailbox. Taking it out (moving it to Inbox,
say) un-snoozes it. Apps that speak Fastmail's snooze extension (the
`https://cyrusimap.org/ns/jmap/mail` capability, as Cyrus IMAP names it) also see and set
the Email `snoozed` property, `{ "until": …, "moveToMailboxId": "inbox" }`, together with
the Snoozed mailbox: setting it snoozes, changing `until` moves the wake-up time, and
`null` (with the email taken out of Snoozed) wakes it. Snoozed mail always comes back to
the Inbox, unread, when its time comes, like snooze in the web app, so `moveToMailboxId`
can only be the Inbox and `setKeywords` isn't supported.

**Push.** Apps can register a push URL (`PushSubscription`); Wren sends a small state
change there whenever something changes, encrypted for the app (RFC 8291) when it gives
keys, and only after the app has confirmed the subscription. Subscriptions last up to 7
days and the app renews them. Apps can also hold an `EventSource` stream open; Wren
ends each stream after 15 minutes and the app reconnects.

**Contacts.** With `urn:ietf:params:jmap:contacts`, apps can suggest addresses as you
type: `ContactCard/query` (filters `text`, `name`, `email` and `inAddressBook`; saved
contacts first, then the people you write to most) and `ContactCard/get` return JSContact
cards with a name, email, phone, company and notes. `ContactCard/set` changes them (see
Wren's extension below); shared mailboxes have none of their own here.

**Wren's extension.** The capability `https://github.com/genisis-lab/mail/jmap` (in every
account, except where noted) adds what the web app has and JMAP doesn't. Its value in each
account is `{ canSend, unsubscribe }`: `canSend` is `false` in a shared mailbox you can read
but not send from, so an app can hide Reply there instead of finding out when sending fails,
and `unsubscribe: true` says this server has the unsubscribe additions below (asking an older
one for their properties is an error). Your own account's value also has `preferences: true`
(the Preferences object below) and `adminRole`: `"owner"`, `"admin"` or `"helpdesk"` when you
may unlock the admin panel from the app (see below), else `null`. Every account's value
also has `features`, a list of what this server offers an app, so it can hide the rest on an
older server: `images` (only when the picture proxy is on; self-hosted Wren has none),
`avatars`, `categories`, `searchFilters`, `labelColors`, `threadActions`, `safety`, `codes`, `privateLinks`,
`nudges`, `report`, `sendNow` and `retry`, and in your own account `savedReplies`,
`settings` and `vacationContactsOnly`. The session's own Wren value has `avatarUrl`, a
template like `downloadUrl`: `<server>/jmap/avatar/{accountId}/{address}`.

- **Calendar invitations.** Email/get's `invite` property is the invitation in an email,
  or `null`: `method`, `summary`, `start` and `end` (UTCDate), `allDay`, `location`,
  `organizer`, `attendees`, `me` (your address and answer), `rsvp` (the answer sent from
  Wren) and `canReply`. `Invite/reply` with `{ emailId, status: "accepted" | "tentative" |
  "declined", comment? }` sends your answer to the organizer, as the web's invite card does.
- **Unsubscribe.** Email/get's `canUnsubscribe` says whether list mail has an unsubscribe
  link Wren can use, and `unsubscribed` whether you've already unsubscribed from its sender.
  `MailingList/unsubscribe` with `{ emailId }` does what the web's Unsubscribe button does and
  returns `{ method, sender }`: `"one-click"` (Wren asked the list), `"email"` (Wren sent the
  list's unsubscribe email) or `"link"`, with a `url` for the app to open in a browser.
- **Message details.** Email/get has these read-only properties (all `null`, `false` or
  absent when there's nothing): `images` (the remote pictures in the HTML, as `{ url: address }`
  where each address is the absolute `/api/img/...` URL that loads it through Wren's picture
  proxy; `null` when the proxy is off), `category` (`"primary"`, `"updates"` or
  `"promotions"`, the inbox tab), `muted` and `followUpAt` (the conversation's mute and "remind
  me if no reply" time), `nudged` (a sent message brought back because nobody replied), `code`
  (the one-time code in incoming mail), `spoofWarning` (claims to be from this server but
  failed every check), `authResults` (`spf`, `dkim`, `dmarc` and reasons), `spamScore`,
  `deliveredTo`, `sentBy` (`{ name, email }`, the teammate who sent it from a shared mailbox)
  and `privateLink` (`{ days, expiresAt }`). Email/changes lists an email when its tab,
  nudge, mute, follow-up or private link changes.
- **Tabs and nudges in queries.** Email/query takes `category` (`"primary"`, `"updates"` or
  `"promotions"`) and `nudged` (`true` or `false`) as filter conditions. Other values are
  `unsupportedFilter`; each counts as one of the filter's 90 parameters.
- **Search filters.** Accounts advertising `searchFilters` accept four additional Email/query
  conditions with the Wren capability. `filename` and `deliveredTo` match a substring of an
  attachment name or the address that received the message. The characters `%` and `_` are
  literal. `hasPackage` is a boolean for shipping mail, excluding orders awaiting shipment.
  `phrase` matches a sequence of words together in the full-text index. Use JMAP's `NOT`
  operator to exclude matches. Clients should check the feature on each account before
  searching to avoid dropping a condition on older servers.
- **Label colours.** Mailbox has `color` (`#rrggbb` for a label, `null` for a built-in
  mailbox). Mailbox/set create and update take it; a bad value is `invalidProperties` and
  changing a built-in mailbox's is `forbidden`. A colour change shows in Mailbox/changes.
- **Pictures of people.** `GET /jmap/avatar/{accountId}/{address}` with the app password
  answers as the web's `/api/avatars/:address` does (your own settings, rate limit and cache
  headers): the picture, or 404 when there is none.
- **Repeating sends.** Accounts advertising `recurringSend` accept
  `recurrence: { frequency: "weekly", timeZone: "America/New_York" }` on a scheduled
  `EmailSubmission/set` creation. Frequencies are `daily`, `weekly` and `monthly`.
  Use a future HOLDUNTIL or HOLDFOR. Each successful delivery schedules one copy
  at the original local time, using the last day in shorter months. Missed dates
  are skipped. `EmailSubmission/get` returns the frequency as `recurrence` on the
  queued submission. Cancelling that submission stops the series and restores
  the draft. Repeats are for personal mail without private links, PGP or reply reminders.
- **Private links.** `privateLinkDays: 1 | 7 | 30` on an EmailSubmission you create sends
  the message as a private link that stops working after that many days, like the web's
  compose option.
- **PGP.** `PgpKey/lookup` with `{ addresses }` returns the public keys Wren knows for
  them, as `{ keys: { address: [{ fingerprint, armored }] } }`. `PgpBackup/get` returns
  your private key backup (`singleton`: `fingerprint`, `armored`, `updatedAt`), still
  encrypted with the passphrase you chose in the browser; Wren never has the passphrase.
  Your own account only. The backup is still set up in the web app.
- **Preferences.** `Preferences/get` and `Preferences/set` (`singleton`, your own account
  only) are the web app's settings that apps can show: `defaultFrom` (one of your addresses,
  or `""` for your mailbox), `signature` (the default, HTML), `signatures` (each address's own,
  which wins over the default; patch one with `signatures/<address>`, and `null` or `""` goes
  back to the default) and `signatureOnReplies`. Also settable: `undoSendSeconds` (a whole
  number, 0 to 30), `showImages` (`"ask"` or `"always"`), `inboxTabs` and `senderPictures`
  (true or false). Read-only, so an app can show them: `forwardingTo` (the address when
  forwarding is on, else `null`), `sendingPaused` and `retention` (`{ trashDays, spamDays }`);
  setting one is `invalidProperties`. Changing the settings that guard the account
  (forwarding, sign-in alerts, two-step sign-in, app passwords) isn't here on purpose: an app
  password reads and sends mail, it doesn't get to send your mail elsewhere for good or hide
  new sign-ins.
- **Pinned conversations.** Accounts listing `pins` support `pin` and `unpin` in
  `Thread/act`. Every email in the conversation has the same Boolean `pinned`
  property. Sort an inbox query by `pinned` descending, then `receivedAt`
  descending to put pinned conversations first across pages. Pins leave the
  messages in their existing folders.
- **Waiting for replies.** Accounts listing `waiting` accept a UTCDate in
  `draftFollowUpAt` when creating a draft with `Email/set`. Read it back with
  `Email/get`. An `EmailSubmission/set` create can override the draft reminder
  with `followUpAt` or clear it with `null`. Choose a time after the scheduled
  send. The reminder starts on successful delivery. Cancelling a pending send
  restores the reminder on the draft. Use `Email/query` with `{ "waiting": true }`
  and `collapseThreads: true` to find conversations still awaiting a reply.
  Sorting by `followUpAt` ascending puts due nudges first, then upcoming reminders.
- **Shared inboxes.** Accounts with the `team` feature offer `Team/get` with
  `{ threadId }` and `Team/update` with `{ threadId, change }`. Use
  `{ type: "assign", memberId: 42 }` (null to clear), `{ type: "resolve", resolved: true }`
  (false to reopen) or `{ type: "note", text: "..." }` (up to 2,000 characters).
  Both return `members`, `me`, `assignedTo`, `resolved`, the latest 50 internal
  `notes` (oldest first, `createdAt` in Unix milliseconds) and `olderNotes`.
  Member identifiers are numbers. Notes stay separate from email. `Email/get`
  can request `teamLabel` for the assignee’s name or “Resolved”.
  When a teammate has already sent or queued a reply to the same Message-ID,
  `EmailSubmission/set` reports `teamReply` and leaves the draft intact. After
  the person confirms, retry with `confirmTeamReply: true` on the submission.
- **Conversations.** `Thread/act` with `{ threadIds, action }` (up to 500 thread ids;
  unknown ones are ignored) does what the web's conversation menu does and returns
  `{ changed }`. `action.type` is `"mute"`, `"unmute"`, `"category"` (with `category`:
  `"primary"`, `"updates"` or `"promotions"`), `"followUp"` (with `at`, a UTCDate in the
  future), `"cancelFollowUp"` or `"merge"` (two or more threads).
- **Junk and phishing.** `Email/reportPhishing` with `{ emailId }` moves that sender's mail in
  the conversation to Spam and alerts the admins, as the web's Report phishing does (received
  mail only). `Sender/block` with `{ address }` (an address or a domain) blocks the sender and
  moves their mail in the Inbox and Archive to Spam; it returns `{ address, moved }`.
- **Outbox.** Accounts advertising `outbox` with `canSend` accept `Outbox/get` with
  `{ accountId, before? }`. The response contains `accountId`, a `list` of up to
  50 submissions (newest first) and `next`. Pass the submission id in `next` as
  `before` for the next page. A null value means there are no more pages.
  Each entry has `id`, `emailId`, `threadId`, `subject`, `sender`, `status`
  (`queued`, `sending` or `failed`), `error`, `nextAttempt`, `recurrence` and
  `canStop`. Use `EmailSubmission/set` to cancel a stoppable submission.
  Mail queued on a device appears here only after the server accepts it.
- **Sending.** `EmailSubmission/sendNow` with `{ emailId }` skips the rest of an undo-send
  wait (`invalidArguments` once the message is no longer waiting). `EmailSubmission/retry`
  with `{ emailId }` tries a failed send again. `PrivateLink/withdraw` with `{ emailId }`
  stops a private link working now. Each returns `{ emailId }`, and is `forbidden` in a
  shared mailbox you can't send from.
- **Saved replies.** `SavedReply/get` and `SavedReply/set` (your own account only) are the
  web's saved replies: `{ id, name, html, updated }`, with the same limits (200 replies, a
  name of up to 80 characters, html up to 100,000). `/set` creates, updates `name` and `html`,
  and destroys; `ifInState` works as usual (`overQuota` past 200).
- **Contacts you can change.** `ContactCard/set` (with `urn:ietf:params:jmap:contacts` in
  `using`, your own account only) creates, updates and destroys cards in the `contacts` address
  book, with the web's checks. A card has `name.full` (up to 100 characters), one entry in
  `emails` (required), and the first entry of `phones` (`number`), `organizations` (`name`) and
  `notes` (`note`). `addressBookIds` may be left out or `{ contacts: true }`. Patches such as
  `name/full` and `phones/p1/number` work. Creating a card for an address you already have
  updates that contact, as the web's Add contact does, so the answer's `id` may be an old one;
  changing a card to an address another card has is `invalidProperties`. Cards in `recent` can't
  be changed or destroyed (`forbidden`; create a card for the address to save it).
  `ContactCard/import` with `{ vcard }` (the text of a .vcf file, up to 5,000,000 characters
  and 5,000 contacts) adds its people as the web's Import does and returns
  `{ added, updated, skipped }`; a file with nobody in it is `invalidArguments`.
  `ContactCard/export` returns `{ vcard }`, your saved contacts as a .vcf file.
- **Contact groups.** `ContactGroup/get` and `ContactGroup/set` (your own account only):
  `{ id, name, contactIds, members }`. `contactIds` are the ContactCard ids of members who are
  your contacts; `members` (`[{ address, name }]`) is everyone in the group, as the web keeps it
  (people who aren't contacts are only here). Create and update take `name` and either
  `contactIds` or `members`, not both; a name alone leaves the members alone. A group has 1 to
  500 members and a name of 1 to 80 characters, and names are unique (`invalidProperties`).
- **Saved searches.** `SavedSearch/get` and `SavedSearch/set` (your own account only):
  `{ id, name, query, position }` in the web's order. Create takes `name` (up to 60) and `query`
  (up to 500); update also takes `position`. A search you already saved, or a 51st, is
  `invalidProperties` and `overQuota`.
- **Aliases and sign-up addresses.** `Alias/get` (your own account only) lists your mailbox
  address and your aliases: `{ id, address, name, kind` (`"mailbox"` or `"alias"`)`, own, enabled,
  throwaway, description, created, received, lastReceived }`. Its answer also has `domains`
  (where new addresses can be made) and `policy` (what the web's form shows: `enabled`, `limit`,
  `used`, `domain`, and `throwaway` with its own `enabled`, `limit` and `used`).
  `Alias/set` creates an alias with `{ localPart, name }`, or a sign-up address with
  `{ throwaway: true, label, description }`; the answer is the new object. Update takes `enabled`
  (off means mail to it bounces) and `description`; destroy removes an alias you made. The
  web's refusals come back as they are: `forbidden` when your administrator manages aliases or
  hasn't allowed sign-up addresses, `overQuota` past the limits, `invalidProperties` for a
  reserved or taken address. Changes are in the audit log.
- **Subscriptions.** `Subscription/get` (your own account only) is the web's Manage
  subscriptions: senders of list mail in the last six months, busiest first, each
  `{ id` (the sender's address)`, sender, name, recent` (emails in 30 days)`, total, lastAt,
  emailId` (the newest, for `MailingList/unsubscribe`)`, unsubscribedAt }`. There is no `/set`.
- **Packages.** `Package/get` (your own account only) is the web's Packages page: on their way
  and delivered in the last 60 days, each `{ id` (the same as `emailId`)`, emailId, threadId,
  status, statusAt, eta, merchant, carrier, tracking, order, item, items, image, imageUrl,
  orderUrl, trackUrl, emails }`. `imageUrl` is the picture through Wren's picture proxy as an
  absolute address, or `null`. There is no `/set`.
- **Calendar.** `CalendarEvent/query` with `{ after, before }` (UTC dates, up to 100 days
  apart, as the web's month view) answers `{ ids }` in time order. `CalendarEvent/get` and
  `/set` (your own account only) give `{ id, title, start, end, allDay, location, notes,
  recurring, canEdit, invite }`. Your own events have ids like `"12"`: `/set` creates, updates
  and destroys them with the web's checks (a title, an end after the start, all-day events from
  midnight to midnight UTC). Invitations in your mail show up too, with ids like `"i345"`, and
  `canEdit: false`. `invite` is `{ emailId, threadId, answer, cancelled, canReply, organizer,
  attendees }`; `answer` is `accepted`, `tentative`, `declined` or `null`. Changing or
  destroying one is `forbidden`: answer it with `Invite/reply`. `/get` with `ids: null` lists
  your own events only; ask for invitations by query. Only repeating invitations' first
  occurrence shows, as on the web.
- **Filters.** `Filter/get` and `Filter/set` (your own account only) are the web's filters: `{ id,
  name, enabled, criteria, actions, canEdit }`. `criteria` has `from`, `to`, `subject`,
  `hasWords`, `doesNotHave`, `hasAttachment`; `actions` has `skipInbox`, `markRead`, `star`,
  `important`, `labelId` (a mailbox id), `trash`, `neverSpam`, `alwaysSpam`. Updates can patch
  inside them (`"actions/star": true`). Same checks as the web: at least one condition, a
  known label. A filter that forwards mail shows with `canEdit: false` and `forwardTo`. Making or
  changing one that forwards, or changing or destroying an existing one, is `forbidden`
  ("Filters that forward mail are changed on Wren on the web").
- **Blocked senders.** `BlockedSender/get` and `/set` (your own account only): `{ id, pattern,
  createdAt }`. `/set` creates (a pattern of 2 to 254 characters, lowercased; blocking one twice
  keeps the first) and destroys. It doesn't update.
- **PGP keys.** The app does the cryptography; the server only keeps keys. `PgpKey/get` and
  `/set` are other people's public keys: `{ id, fingerprint, name, emails, armored, createdAt }`.
  Create with `{ armored }` (saving a key again replaces it, and `updated: true` says so;
  `overQuota` past 500); destroy by id. Private keys are refused. `PgpBackup/set { armored }`
  keeps the passphrase-protected private key backup (`null` removes it) and answers `{ backup:
  { fingerprint, updatedAt } | null }`; an unprotected key, a key that isn't for you, or a
  different key than the one backed up is refused. `PgpPublished/get` lists your published
  public key (id `singleton`, same properties as above), and `PgpPublished/set { armored }`
  publishes it (`null` withdraws it) and answers `{ published }`.
- **Vacation.** With this capability, VacationResponse has `contactsOnly` (true or false: the
  web's "Only reply to my contacts"). A `textBody` is stored as given, and an `htmlBody` as its
  text, since the web's form is plain text.

**Identity changes.** `Identity/set` updates `name` (your mailbox's name, as Settings →
Account does; aliases and groups are named by an admin) and `htmlSignature` or
`textSignature` (that address's own signature, as in the Preferences above). Creating and
destroying identities is refused: addresses come from an admin. Shared mailboxes' names and
signatures are an admin's too.

**The admin panel in an app.** An app password never reaches the admin panel. An app that
wants it (Wren for Mac's Admin window) unlocks it first, with HTTPS calls next to JMAP, using
the same app password:

1. `POST /jmap/admin/unlock` with `{ password, device }`: the **account** password (the app
   password is refused here). Same attempt limits as the sign-in page, and the admin IP
   allowlist applies. Answers `{ challenge, role, steps, expiresAt }`; `steps` says which second
   steps this person can use: `totp`, `web`, and `email` (a masked recovery address, or `null`).
2. One second step, within 10 minutes:
   - `totp`: `POST /jmap/admin/unlock/verify` with `{ challenge, step: "totp", code }` (a recovery
     code works too).
   - `web`: `POST /jmap/admin/unlock/web` with `{ challenge }` answers a two-digit `number` and the
     `/approve` page. The person types the number there, in a browser signed in with two factors
     (a 2-step code or a passkey that checked a PIN or biometric); a wrong number denies the
     request. Meanwhile the app calls `verify` with `step: "web"` every few seconds: `202
     { waiting: true }` until it's answered.
   - `email`: `POST /jmap/admin/unlock/email` with `{ challenge }` sends a 6-digit code to the
     **confirmed recovery address**, never the Wren mailbox (anyone with the app password can
     read that); then `verify` with `step: "email"` and the code. Five wrong codes and it stops
     working.
3. `verify` answers `{ token, role, expiresAt, idleSeconds }`. The app sends `X-Wren-Admin:
   <token>` with its usual `Authorization` to `/api/admin/*` (and `X-Wren: 1` on changes). The
   token works only with the same app password, for 15 minutes after its last use and an hour
   at most. It reaches the whole admin API, as a signed-in browser does: role checks, helpdesk
   limits, the IP allowlist and the owner-only steps (the encryption key takes the owner's
   password and 2-step code again; restores are the owner's) apply as on the web, and admin
   actions are audited with `via: "app"`. Downloads (exports, backups) stream as on the web, and
   `POST /api/admin/restore` takes the export file as the raw request body. `POST /jmap/admin/lock` ends it; revoking the app password, turning
   off the person's mail apps or taking away the role ends it too.

Each unlock and failed attempt shows in the person's sign-in activity and the audit log.

**Not yet:** Mailboxes don't nest, and `queryChanges` isn't
supported, so apps re-run their queries.

## Limits and safety

- 20 failed sign-ins from one IP address within 15 minutes block that address for the
  rest of the 15 minutes.
- Requests: up to 10 MB, 16 method calls and 500 objects per call; 4 requests and 4
  uploads at once per person. Uploads are limited to the attachment size limit in
  **Admin → Settings → Limits**; uploads nothing uses are removed after a day.
- Push URLs must be public `https://` addresses (no IP addresses or local names).
- Downloads are sent as attachments with a sandboxing Content-Security-Policy.
- People who must choose a new password or set up two-step sign-in do that in the web
  app first.

## How it works (for developers)

The code is in `src/server/jmap/`. Requests reach the Durable Object like `/api/*`
(`run_worker_first` in `wrangler.toml` lists `/jmap/*` and `/.well-known/jmap`).

- **Change log.** SQLite triggers (migration 13) record every change an app can see in
  `jmap_changes`, whichever code path made it: a per-mailbox counter (`jmap_modseq`)
  and a random tag per change. A state string is `{counter}-{tag}`, so after a
  point-in-time recovery or a backup restore an app's old state no longer matches and it
  gets `cannotCalculateChanges` and starts over, instead of missing changes. Entries
  older than 30 days are pruned by hourly maintenance.
- **Ids.** `M{message}T{thread}C{created}[V{revision}]` for emails,
  `T{thread}C{created}` for threads, `L{label}C{created}` for labels and the folder
  names for folders. The creation time keeps an id from coming back when SQLite reuses
  a rowid. JMAP emails never change, so merging conversations or editing a draft gives
  the email a new id (the old one is destroyed and a new one created). Raw messages and
  body parts are `R…` and `P…` blobs named the same way; attachments and uploads are
  `A{attachment}`.
- **Accounts.** An account id is `u{user id}`: the person's own, or a shared mailbox's
  (`users.kind = 'shared'`). Every method call, download and upload looks up the
  person's membership again before touching the mailbox; inside a call the mailbox is
  `ctx.user` and the person `ctx.actor`, like `user` and `actor` in the web app's
  `actAsMailbox`. The change log is kept per mailbox, so a shared mailbox's changes are
  the same for all its members.
- **Push** runs after each request, incoming mail and background work, only when
  someone is listening. A change to a mailbox goes to its person, or to a shared
  mailbox's members as they are at that moment.
