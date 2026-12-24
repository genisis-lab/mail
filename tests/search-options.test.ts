import { describe, expect, it } from 'vitest';
import { matchRoutes } from 'react-router';
import { parseSearch, tokenize } from '../src/server/mail/search';
import { searchTerms } from '../src/web/lib/format';
import { buildSearchQuery, filterFromSearch, searchFields, searchTokens } from '../src/web/lib/search';

describe('Search options', () => {
  const query = 'is:unread newer_than:7d filename:"May 50%_off.pdf" -has:attachment -from:"Bob Smith" -"two words" deliveredto:me+shop category:updates has:package';
  const terms = (s: string) => parseSearch(s, 1_800_000_000_000).map(({ typed: _, ...term }) => JSON.stringify(term)).sort();

  it('uses the same token boundaries as the server, including quoted exclusions and unicode whitespace', () => {
    for (const q of [query, 'from:"Ada Lovelace" --two - "" "is:unread" "plain words"', 'in:all A\u00a0東京 test: -has:label -wrong:"x z"']) {
      expect(searchTokens(q).map(({ typed: _, ...token }) => token)).toEqual(tokenize(q));
    }
  });

  it('edits one field without dropping or reversing other conditions', () => {
    const fields = searchFields(query);
    expect(fields).toMatchObject({
      hasAttachment: false, hasPackage: true, within: '7d', filename: 'May 50%_off.pdf', deliveredto: 'me+shop', category: 'updates',
      without: '"two words"', other: 'is:unread -has:attachment -from:"Bob Smith"',
    });
    fields.from = 'Grace Hopper';
    expect(terms(buildSearchQuery(fields))).toEqual(terms(query + ' from:"Grace Hopper"'));
    expect(searchTerms(query)).toEqual([]);
  });

  it('retains repeated fields, unknown keys, exact phrases and non-standard dates', () => {
    for (const q of ['from:one from:two in:Sent in:archive newer_than:3d -larger:3M', 'label:"Travel plans" cc:dev "Ada Lovelace" -"x y" -has:package', 'has:tracking category:forums -in:trash "is:unread" foo:bar']) {
      expect(terms(buildSearchQuery(searchFields(q)))).toEqual(terms(q));
    }
  });

  it('refuses to offer a mail rule when the search would lose conditions', () => {
    expect(filterFromSearch('from:ada to:dev subject:"June plans" "new budget" -"next week" -draft has:attachment')).toEqual({
      from: 'ada', to: 'dev', subject: 'June plans', hasWords: 'new budget', doesNotHave: 'next week, draft', hasAttachment: true,
    });
    for (const term of ['from:alan', '-from:ada', 'subject:"one OR two"', 'label:work', 'has:package', 'in:inbox', 'filename:pdf', 'newer_than:7d', 'is:unread', 'one two', '-has:attachment']) {
      expect(filterFromSearch('from:ada ' + term)).toBeNull();
    }
  });

  it('accepts percent signs exactly once through the search route', () => {
    const typed = 'subject:"50% off" filename:"100%25+%.pdf"';
    const q = matchRoutes([{ path: '/search/:q' }], '/search/' + encodeURIComponent(typed))![0].params.q!;
    expect(q).toBe(typed);
    expect(terms(buildSearchQuery(searchFields(q)))).toEqual(terms(typed));
  });
});
