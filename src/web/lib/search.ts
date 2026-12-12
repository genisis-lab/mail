import type { FilterCriteria } from '../../shared/types';

/** Keep the original spelling so the editor can carry through terms it doesn't offer.
 * This is the lexical part of engine/search. The server still interprets the terms. */
export function searchTokens(query: string) {
  const out = [];
  for (const [typed, minus, key, phrase, word] of query.matchAll(/(-)?(?:([a-z_]+):)?(?:"([^"]*)"|(\S+))/gi)) {
    const value = phrase ?? word;
    if (value || key) out.push({ typed, key: key?.toLowerCase() ?? null, value, negate: !!minus });
  }
  return out;
}

export const searchSpans = { '1d': '1 day', '7d': '1 week', '1m': '1 month', '6m': '6 months', '1y': '1 year' };
export const searchFolders = { inbox: 'Inbox', sent: 'Sent', drafts: 'Drafts', archive: 'Archived', spam: 'Spam', trash: 'Trash', anywhere: 'Mail & Spam & Trash' };
export const searchCategories = { primary: 'Primary', updates: 'Updates', promotions: 'Promotions' };

export function searchFields(query: string) {
  const fields = {
    from: '', to: '', subject: '', deliveredto: '', filename: '', category: '', folder: '', within: '',
    words: '', without: '', other: '', hasAttachment: false, hasPackage: false,
  };
  const words = [], without = [], other = [];
  for (const { typed, key, value, negate } of searchTokens(query)) {
    const lower = value.toLowerCase();
    const folder = lower === 'all' ? 'anywhere' : lower;
    if (!key) {
      if (negate) without.push(typed.slice(1));
      else words.push(typed);
    } else if (negate || !value) other.push(typed);
    else if ((key === 'from' || key === 'to' || key === 'subject' || key === 'filename' || key === 'deliveredto') && !fields[key]) fields[key] = value;
    else if (key === 'in' && !fields.folder && Object.hasOwn(searchFolders, folder)) fields.folder = folder;
    else if (key === 'newer_than' && !fields.within && Object.hasOwn(searchSpans, lower)) fields.within = lower;
    else if (key === 'category' && !fields.category && Object.hasOwn(searchCategories, lower)) fields.category = lower;
    else if (key === 'has' && !fields.hasAttachment && /^attachments?$/.test(lower)) fields.hasAttachment = true;
    else if (key === 'has' && !fields.hasPackage && /^(packages?|tracking)$/.test(lower)) fields.hasPackage = true;
    else other.push(typed);
  }
  return { ...fields, words: words.join(' '), without: without.join(' '), other: other.join(' ') };
}

export function buildSearchQuery(fields: ReturnType<typeof searchFields>) {
  const terms: string[] = [];
  for (const key of ['from', 'to', 'subject', 'deliveredto', 'filename', 'category'] as const) {
    const value = fields[key];
    if (value) terms.push(key + ':' + (/\s/.test(value) ? '"' + value + '"' : value));
  }
  if (fields.words.trim()) terms.push(fields.words.trim());
  for (const { typed } of searchTokens(fields.without)) terms.push('-' + typed);
  if (fields.hasAttachment) terms.push('has:attachment');
  if (fields.hasPackage) terms.push('has:package');
  if (fields.within) terms.push('newer_than:' + fields.within);
  if (fields.folder) terms.push('in:' + fields.folder);
  if (fields.other.trim()) terms.push(fields.other.trim());
  return terms.join(' ');
}

/** Only pass representable criteria to a rule that might forward or delete future mail.
 * The filter engine treats commas and OR as alternatives, and matches one positive phrase. */
export function filterFromSearch(query: string): FilterCriteria | null {
  const criteria: FilterCriteria = {};
  const excluded = [];
  for (const { key, value, negate } of searchTokens(query)) {
    if (!value.trim() || /,|\s+OR\s+/i.test(value)) return null;
    if (!key) {
      if (negate) excluded.push(value);
      else if (!criteria.hasWords) criteria.hasWords = value;
      else return null;
    } else if (negate) return null;
    else if (key === 'has' && /^attachments?$/i.test(value)) criteria.hasAttachment = true;
    else if ((key === 'from' || key === 'to' || key === 'subject') && !criteria[key]) criteria[key] = value;
    else return null;
  }
  if (excluded.length) criteria.doesNotHave = excluded.join(', ');
  return criteria;
}
