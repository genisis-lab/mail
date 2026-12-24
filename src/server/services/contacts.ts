/**
 * The person's contacts and contact groups, shared by the web's /api/contacts routes and JMAP
 * (ContactCard/set, ContactCard/import, ContactCard/export, ContactGroup).
 */
import { z } from 'zod';
import { all, get, insert, now, run, tx } from '../db/index.js';
import { badRequest, notFound } from '../lib/http.js';
import { isEmail, normalizeEmail } from '../lib/addr.js';

export const contactSchema = z.object({
  email: z.string().email().max(254),
  name: z.string().max(100).default(''),
  phone: z.string().max(50).default(''),
  company: z.string().max(100).default(''),
  notes: z.string().max(5000).default(''),
});
export type ContactInput = z.infer<typeof contactSchema>;

export const importSchema = z
  .array(
    z.object({
      email: z.string().max(254),
      name: z.string().max(100).default(''),
      phone: z.string().max(50).default(''),
      company: z.string().max(100).default(''),
      notes: z.string().max(5000).default(''),
    }),
  )
  .min(1)
  .max(5000);

/** Check input with a schema; a failure reads as the web's does ("email: Invalid email"). */
export function parseInput<T>(schema: z.ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw badRequest(`${issue.path.join('.') || 'body'}: ${issue.message}`, 'validation');
  }
  return r.data;
}

/** Save a contact; one you already have with that address is updated and kept. */
export function saveContact(userId: number, input: ContactInput) {
  run(
    `INSERT INTO contacts (user_id, email, name, phone, company, notes, saved, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(user_id, email) DO UPDATE SET name = excluded.name, phone = excluded.phone, company = excluded.company, notes = excluded.notes, saved = 1`,
    [userId, normalizeEmail(input.email), input.name, input.phone, input.company, input.notes, now()],
  );
}

/** Change a contact by row id; false when it isn't the person's. */
export function updateContact(userId: number, id: number, input: ContactInput): boolean {
  return !!run(`UPDATE contacts SET email = ?, name = ?, phone = ?, company = ?, notes = ?, saved = 1 WHERE id = ? AND user_id = ?`, [
    normalizeEmail(input.email),
    input.name,
    input.phone,
    input.company,
    input.notes,
    id,
    userId,
  ]).changes;
}

export function deleteContact(userId: number, id: number): boolean {
  return !!run('DELETE FROM contacts WHERE id = ? AND user_id = ?', [id, userId]).changes;
}

/** Bulk import. Existing contacts keep their details unless the file has more. */
export function importContacts(userId: number, contacts: z.infer<typeof importSchema>) {
  let added = 0;
  let updated = 0;
  let skipped = 0;
  tx(() => {
    for (const ct of contacts) {
      const email = normalizeEmail(ct.email);
      if (!isEmail(email)) {
        skipped++;
        continue;
      }
      const existing = get<{ id: number }>('SELECT id FROM contacts WHERE user_id = ? AND email = ?', [userId, email]);
      if (existing) {
        run(
          `UPDATE contacts SET name = COALESCE(NULLIF(?, ''), name), phone = COALESCE(NULLIF(?, ''), phone), company = COALESCE(NULLIF(?, ''), company),
             notes = COALESCE(NULLIF(?, ''), notes), saved = 1 WHERE id = ?`,
          [ct.name.trim(), ct.phone.trim(), ct.company.trim(), ct.notes.trim(), existing.id],
        );
        updated++;
      } else {
        insert('INSERT INTO contacts (user_id, email, name, phone, company, notes, saved, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)', [
          userId,
          email,
          ct.name.trim(),
          ct.phone.trim(),
          ct.company.trim(),
          ct.notes.trim(),
          now(),
        ]);
        added++;
      }
    }
  });
  return { added, updated, skipped };
}

const vEscape = (s: string) => s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');
const csvCell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** The saved contacts as a vCard (vcf) or CSV file. */
export function exportContacts(userId: number, format: 'vcf' | 'csv'): string {
  const rows = all<any>('SELECT * FROM contacts WHERE user_id = ? AND saved = 1 ORDER BY name COLLATE NOCASE, email', [userId]);
  return format === 'csv'
    ? ['Name,Email,Phone,Company,Notes', ...rows.map((r) => [r.name, r.email, r.phone, r.company, r.notes].map(csvCell).join(','))].join('\r\n') + '\r\n'
    : rows
        .map((r) =>
          [
            'BEGIN:VCARD',
            'VERSION:3.0',
            `FN:${vEscape(r.name || r.email)}`,
            `EMAIL;TYPE=INTERNET:${r.email}`,
            r.phone ? `TEL:${vEscape(r.phone)}` : '',
            r.company ? `ORG:${vEscape(r.company)}` : '',
            r.notes ? `NOTE:${vEscape(r.notes)}` : '',
            'END:VCARD',
          ]
            .filter(Boolean)
            .join('\r\n'),
        )
        .join('\r\n') + '\r\n';
}

// ── Reading vCard files (the web app's browser does this before it imports) ──

const clip = (s: string, n: number) => s.trim().slice(0, n);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const unescapeVcard = (v: string) => v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');

/** The contacts in a vCard (.vcf) file: one per email address, as the web's file reader makes them. */
export function contactsFromVcard(text: string): z.input<typeof importSchema> {
  // Unfold continuation lines (RFC 6350 §3.2).
  const lines = text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const out: z.input<typeof importSchema> = [];
  let card: { fn: string; n: string; emails: string[]; tel: string; org: string; note: string } | null = null;
  for (const line of lines) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    const head = line.slice(0, i);
    const value = line.slice(i + 1);
    const prop = head.split(';')[0].replace(/^item\d+\./i, '').toUpperCase();
    if (prop === 'BEGIN' && value.trim().toUpperCase() === 'VCARD') card = { fn: '', n: '', emails: [], tel: '', org: '', note: '' };
    else if (!card) continue;
    else if (prop === 'END') {
      const n = card.n.split(';').map(unescapeVcard);
      const name = card.fn || [n[1], n[2], n[0]].filter(Boolean).join(' ');
      for (const e of card.emails.map((e) => e.trim().replace(/^mailto:/i, '')).filter((e) => EMAIL.test(e))) {
        out.push({ email: e, name: clip(name, 100), phone: clip(card.tel, 50), company: clip(card.org, 100), notes: clip(card.note, 5000) });
      }
      card = null;
    } else if (prop === 'FN') card.fn = unescapeVcard(value);
    else if (prop === 'N') card.n = value;
    else if (prop === 'EMAIL') card.emails.push(unescapeVcard(value));
    else if (prop === 'TEL' && !card.tel) card.tel = unescapeVcard(value).replace(/^tel:/i, '');
    else if (prop === 'ORG' && !card.org) card.org = unescapeVcard(value.split(/(?<!\\);/)[0]);
    else if (prop === 'NOTE') card.note = unescapeVcard(value);
  }
  return out;
}

// ── Groups: a name ("Design team") that adds everyone in it as recipients ───

export const groupSchema = z.object({
  name: z.string().trim().min(1).max(80),
  members: z.array(z.object({ address: z.string().email().max(254), name: z.string().max(100).default('') })).min(1).max(500),
});
export type GroupInput = z.infer<typeof groupSchema>;

interface GroupRow {
  id: number;
  name: string;
}

export function groupsFor(userId: number, q?: string) {
  const groups = q
    ? all<GroupRow>('SELECT id, name FROM contact_groups WHERE user_id = ? AND name LIKE ? ORDER BY name LIMIT 5', [userId, `%${q}%`])
    : all<GroupRow>('SELECT id, name FROM contact_groups WHERE user_id = ? ORDER BY name', [userId]);
  return groups.map((g) => ({
    id: g.id,
    name: g.name,
    members: all<{ address: string; name: string }>('SELECT address, name FROM contact_group_members WHERE group_id = ? ORDER BY rowid', [g.id]),
  }));
}

function saveMembers(groupId: number, members: GroupInput['members']) {
  run('DELETE FROM contact_group_members WHERE group_id = ?', [groupId]);
  for (const m of members) run('INSERT OR IGNORE INTO contact_group_members (group_id, address, name) VALUES (?, ?, ?)', [groupId, normalizeEmail(m.address), m.name.trim()]);
}

export function createGroup(userId: number, input: GroupInput): number {
  if (get('SELECT 1 FROM contact_groups WHERE user_id = ? AND name = ?', [userId, input.name])) throw badRequest('You already have a group with that name');
  return tx(() => {
    const gid = insert('INSERT INTO contact_groups (user_id, name, created_at) VALUES (?, ?, ?)', [userId, input.name, now()]);
    saveMembers(gid, input.members);
    return gid;
  });
}

export function updateGroup(userId: number, id: number, input: GroupInput) {
  if (!get('SELECT 1 FROM contact_groups WHERE id = ? AND user_id = ?', [id, userId])) throw notFound();
  if (get('SELECT 1 FROM contact_groups WHERE user_id = ? AND name = ? AND id != ?', [userId, input.name, id])) throw badRequest('You already have a group with that name');
  tx(() => {
    run('UPDATE contact_groups SET name = ? WHERE id = ?', [input.name, id]);
    saveMembers(id, input.members);
  });
}

export function deleteGroup(userId: number, id: number) {
  if (!run('DELETE FROM contact_groups WHERE id = ? AND user_id = ?', [id, userId]).changes) throw notFound();
}
