/**
 * Gmail-style search query → SQL conditions over `messages m`.
 *
 * Supported: free text, "exact phrases", from: to: cc: bcc: subject: label:
 * has:attachment|package is:unread|read|starred|important|snoozed in:<folder>|anywhere
 * before: after: older_than: newer_than: larger: smaller: filename:
 * deliveredto: category:primary|updates|promotions and negation with a
 * leading "-".
 *
 * The search is read by Wren's shared parser (`parseSearch`), and only the SQL
 * is built here. wren-search.wasm is built from engine/search in
 * genisis-lab/wren-mac with its scripts/build-search-wasm.sh; don't edit it here.
 */

import searchWasm from './wren-search.wasm';

export interface SqlFragment {
  where: string[];
  params: unknown[];
  /** True when the query explicitly chose a folder (in:...), so callers skip default scoping. */
  scoped: boolean;
}

interface Token {
  key: string | null;
  value: string;
  negate: boolean;
}

/**
 * What a word of a search asks for, as Wren's shared search parser reads it. The parser is Rust (engine/search in
 * genisis-lab/wren-mac), built to WebAssembly (wren-search.wasm), and the Mac app runs the same code, so a search
 * means the same in both. Dates and sizes are in `number` (milliseconds since 1970, bytes).
 */
export interface SearchPart {
  kind:
    | 'text' | 'from' | 'to' | 'cc' | 'bcc' | 'subject' | 'deliveredTo' | 'filename' | 'label' | 'category'
    | 'hasAttachment' | 'hasLabels' | 'hasPackage' | 'unread' | 'read' | 'starred' | 'important' | 'snoozed'
    | 'in' | 'anywhere' | 'before' | 'after' | 'larger' | 'smaller';
  value?: string;
  number?: number;
  negate: boolean;
  /** The word as typed. */
  typed: string;
}

interface SearchEngine {
  memory: WebAssembly.Memory;
  wren_alloc(len: number): number;
  wren_out_len(): number;
  wren_search_parse(ptr: number, len: number, now: number): number;
  wren_search_tokens(ptr: number, len: number): number;
}

let engine: SearchEngine | undefined;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Runs one of the parser's calls on `text` and reads its JSON answer. */
function callEngine<T>(text: string, run: (e: SearchEngine, ptr: number, len: number) => number): T {
  engine ??= new WebAssembly.Instance(searchWasm, {}).exports as unknown as SearchEngine;
  const bytes = encoder.encode(text);
  const ptr = engine.wren_alloc(bytes.length);
  new Uint8Array(engine.memory.buffer, ptr, bytes.length).set(bytes);
  const out = run(engine, ptr, bytes.length);
  return JSON.parse(decoder.decode(new Uint8Array(engine.memory.buffer, out, engine.wren_out_len()))) as T;
}

/** The words of a search as typed: words, key:value pairs and "quoted words", each maybe with a leading "-". */
export function tokenize(q: string): Token[] {
  const tokens = callEngine<(Token & { typed: string })[]>(q, (e, ptr, len) => e.wren_search_tokens(ptr, len));
  return tokens.map(({ key, value, negate }) => ({ key, value, negate }));
}

/**
 * A search read into terms. Only the first 24 words count, so a query stays well under SQLite's bound-parameter
 * limit (100 on Durable Objects); words that ask for nothing Wren knows (is:sparkly, a date that isn't one) are
 * left out. older_than: and newer_than: count back from `now`.
 */
export function parseSearch(q: string, now = Date.now()): SearchPart[] {
  return callEngine<SearchPart[]>(q, (e, ptr, len) => e.wren_search_parse(ptr, len, now));
}

export const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Shared with Email/query. Only shipping mail counts as a package, not an order awaiting shipment. */
export const searchSql = {
  deliveredTo: `COALESCE(m.delivered_to, '') LIKE ? ESCAPE '\\'`,
  filename: `EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.filename LIKE ? ESCAPE '\\')`,
  hasPackage: `(COALESCE(m.parcel, '') <> '' AND m.parcel NOT LIKE '%"weak":true%')`,
};

/** Quote a term for FTS5 so user input can't inject operators. */
export function ftsTerm(word: string, prefix = true): string {
  const clean = word.replace(/"/g, '""').trim();
  if (!clean) return '';
  return `"${clean}"${prefix && !/\s/.test(clean) ? '*' : ''}`;
}

export function buildSearch(q: string, userId: number, now = Date.now()): SqlFragment {
  const where: string[] = [];
  const params: unknown[] = [];
  const positive: string[] = [];
  let scoped = false;

  const cond = (sql: string, negate: boolean, ...p: unknown[]) => {
    where.push(negate ? `NOT (${sql})` : sql);
    params.push(...p);
  };

  for (const t of parseSearch(q, now)) {
    const v = t.value ?? '';
    const n = t.number ?? 0;
    switch (t.kind) {
      case 'from':
        cond(`(m.from_addr LIKE ? ESCAPE '\\' OR m.from_name LIKE ? ESCAPE '\\')`, t.negate, like(v), like(v));
        break;
      case 'to':
        cond(`(m.to_json LIKE ? ESCAPE '\\' OR m.cc_json LIKE ? ESCAPE '\\' OR m.bcc_json LIKE ? ESCAPE '\\')`, t.negate, like(v), like(v), like(v));
        break;
      case 'cc':
        cond(`m.cc_json LIKE ? ESCAPE '\\'`, t.negate, like(v));
        break;
      case 'bcc':
        cond(`m.bcc_json LIKE ? ESCAPE '\\'`, t.negate, like(v));
        break;
      case 'subject':
        cond(`m.subject LIKE ? ESCAPE '\\'`, t.negate, like(v));
        break;
      case 'deliveredTo':
        cond(searchSql.deliveredTo, t.negate, like(v));
        break;
      case 'category':
        // The parser reads social and forums as updates.
        cond(`m.category = ?`, t.negate, v);
        break;
      case 'label':
        cond(
          `EXISTS (SELECT 1 FROM message_labels ml JOIN labels l ON l.id = ml.label_id WHERE ml.message_id = m.id AND l.user_id = ? AND lower(l.name) = lower(?))`,
          t.negate,
          userId,
          v,
        );
        break;
      case 'hasAttachment':
        cond('m.has_attachments = 1', t.negate);
        break;
      case 'hasLabels':
        cond('EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id)', t.negate);
        break;
      case 'hasPackage':
        cond(searchSql.hasPackage, t.negate);
        break;
      case 'filename':
        cond(searchSql.filename, t.negate, like(v));
        break;
      case 'unread':
        cond('m.is_read = 0', t.negate);
        break;
      case 'read':
        cond('m.is_read = 1', t.negate);
        break;
      case 'starred':
        cond('m.is_starred = 1', t.negate);
        break;
      case 'important':
        cond('m.is_important = 1', t.negate);
        break;
      case 'snoozed':
        cond('m.snoozed_until > ?', t.negate, now);
        break;
      case 'anywhere':
        scoped = true;
        break;
      case 'in':
        scoped = true;
        cond('m.folder = ?', t.negate, v);
        break;
      case 'before':
        cond('m.date < ?', t.negate, n);
        break;
      case 'after':
        cond('m.date >= ?', t.negate, n);
        break;
      case 'larger':
        cond('m.size > ?', t.negate, n);
        break;
      case 'smaller':
        cond('m.size < ?', t.negate, n);
        break;
      case 'text': {
        // Plain words go to FTS; a "key:value" the parser didn't know comes as "key value".
        const term = ftsTerm(v.replace(/[:]/g, ' '), !v.includes(' '));
        if (!term) break;
        if (t.negate) cond('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)', true, term);
        else positive.push(term);
      }
    }
  }
  if (positive.length) {
    where.push('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)');
    params.push(positive.join(' '));
  }
  return { where, params, scoped };
}
