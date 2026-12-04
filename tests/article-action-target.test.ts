import { describe, expect, test } from 'bun:test';
import { matchesArticleActionTarget } from '../src/lib/article-action-target';
const url = 'https://fedizen.net/pub/objects/article';
const status = { id: 'article-id', uri: url, visibility: 'public', account: { id: 'writer' } };
describe('verified article interaction target', () => {
  test('accepts exact public provider identity', () => {
    expect(matchesArticleActionTarget(status, url)).toBe(true);
    expect(matchesArticleActionTarget({ ...status, uri: undefined, url }, url)).toBe(true);
  });
  test('rejects shares, unrelated links, private objects and ambiguous identity', () => {
    for (const s of [
      { ...status, uri: 'https://example.org/another', card: { url } },
      { ...status, reblog: status }, { ...status, quote: status },
      { ...status, visibility: 'private' }, { ...status, visibility: undefined },
      { ...status, account: null }, { ...status, id: '../other' },
      { ...status, uri: url + '?different=1' },
    ]) expect(matchesArticleActionTarget(s, url)).toBe(false);
    expect(matchesArticleActionTarget({ ...status, uri: 'http://localhost/a' }, 'http://localhost/a')).toBe(false);
  });
});
