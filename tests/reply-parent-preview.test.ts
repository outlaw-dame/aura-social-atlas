import { describe, expect, test } from 'bun:test';
import { replyParentFallback } from '../src/lib/reply-parent-preview';
import type { FedizenPost } from '../src/lib/fedizen-feed';

const base = (change: Partial<FedizenPost> = {}): FedizenPost => ({
  id: 'parent-1', statusId: 'parent-1', author: 'Remote Lemmy author',
  handle: '@remote@lemmy.world', url: 'https://lemmy.world/post/1',
  paragraphs: [], ...change,
});

describe('reply parent context', () => {
  test('shows a safe label rather than an empty rectangle for link-only and unavailable text', () => {
    expect(replyParentFallback(base())).toContain('No text preview');
    expect(replyParentFallback(base({ linkTitle: 'A linked article' }))).toBe('A linked article');
    expect(replyParentFallback(base({ longform: { title: 'An article', lede: '' } }))).toBe('An article');
  });
  test('does not replace available body or disclose content behind a warning', () => {
    expect(replyParentFallback(base({ paragraphs: ['Actual content'] }))).toBeNull();
    expect(replyParentFallback(base({ rich: [{ t: 'p', c: [{ t: 'text', v: 'Body' }] }] }))).toBeNull();
    expect(replyParentFallback(base({ cw: 'Spoiler' }))).toBeNull();
  });
  test('shows media and poll context without exposing sensitive images', () => {
    expect(replyParentFallback(base({ sensitive: true, image: 'https://lemmy.world/pictrs/image/1.jpg' }))).toContain('Sensitive media');
    expect(replyParentFallback(base({ image: 'https://lemmy.world/pictrs/image/1.jpg' }))).toBe('Image attached to the original post');
    expect(replyParentFallback(base({ pollState: { id: 'poll', options: [{title:'Yes'}, {title:'No'}], multiple: false, expired: false, voted: false, ownVotes: [] } }))).toContain('Poll attached');
  });
});
