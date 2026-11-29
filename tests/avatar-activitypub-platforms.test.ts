import { describe, expect, test } from 'bun:test';
import { activityPubImageUrl, actorToAuthor } from '../src/lib/article-author';
import { profileFromActor } from '../src/lib/fedi-profile';
import { fromStatuses } from '../src/lib/fedizen-feed';

/**
 * Format-compatibility fixtures, NOT live-account observations. Valid
 * ActivityStreams Image.url / Link.href variants can occur on any platform.
 * The same generic parser must work for accounts from multiple fediverse
 * families; it must not guess URLs for non-public or malformed icons.
 */
const cases = [
  ['Mastodon', 'https://mastodon.social/users/alice', { type: 'Image', mediaType: 'image/png', url: 'https://files.mastodon.social/accounts/alice.png' }, 'https://files.mastodon.social/accounts/alice.png'],
  ['Pixelfed', 'https://pixelfed.social/users/alice', { type: 'Image', url: { type: 'Link', href: 'https://pixelfed.social/storage/alice.webp' } }, 'https://pixelfed.social/storage/alice.webp'],
  ['Misskey', 'https://misskey.example.org/users/alice', ['https://misskey.example.org/media/alice.png'], 'https://misskey.example.org/media/alice.png'],
  ['Akkoma', 'https://akkoma.example.org/users/alice', [{ type: 'Image', url: { href: 'https://akkoma.example.org/media/alice.png' } }], 'https://akkoma.example.org/media/alice.png'],
  ['GoToSocial', 'https://gts.example.org/users/alice', { type: 'Link', href: 'https://gts.example.org/files/alice.png' }, 'https://gts.example.org/files/alice.png'],
  ['Friendica', 'https://friendica.example.org/profile/alice', { type: 'Image', url: 'https://friendica.example.org/photo/alice.png' }, 'https://friendica.example.org/photo/alice.png'],
  ['PeerTube channel', 'https://tube.example.org/video-channels/alice', [{ type: 'Image', width: 64, url: 'https://tube.example.org/lazy-static/avatars/alice.png' }], 'https://tube.example.org/lazy-static/avatars/alice.png'],
  ['Loops', 'https://loops.example.org/ap/users/123', { type: 'Image', url: { href: 'https://loops.example.org/storage/avatars/alice.png' } }, 'https://loops.example.org/storage/avatars/alice.png'],
] as const;

describe('cross-platform ActivityStreams avatar compatibility', () => {
  for (const [software, id, icon, expected] of cases) {
    test(`${software}: actor icon is usable by feed enrichment, author and profile`, () => {
      const actor = { id, preferredUsername: 'alice', type: 'Person', name: 'Alice', icon };
      expect(activityPubImageUrl(icon)).toBe(expected);
      expect(actorToAuthor(actor, 'activitypub')?.avatar).toBe(expected);
      expect(profileFromActor(actor)?.avatar).toBe(expected);
    });
  }
  test('unsafe first icon falls through to a valid alternative regardless of platform', () => {
    const avatar = 'https://mastodon.social/media/current.png';
    expect(activityPubImageUrl([{ type: 'Image', url: 'http://127.0.0.1/unsafe.png' },
      { type: 'Image', url: { type: 'Link', href: avatar } }])).toBe(avatar);
  });
  test('federated API avatars never request private IP, localhost, insecure HTTP or credentialed resources', () => {
    const bad = [
      'http://mastodon.social/avatar.png', 'https://127.0.0.1/private.png',
      'https://localhost/private.png', 'https://alice:secret@mastodon.social/avatar.png',
      'https://metadata.internal/avatar.png', 'javascript:alert(1)',
    ];
    const posts = fromStatuses(bad.map((avatar, i) => ({
      id: String(i), content: '<p>Test</p>',
      account: { acct: 'alice@mastodon.social', avatar },
    })) as never);
    expect(posts.every(p => p.avatar === undefined)).toBe(true);
    expect(fromStatuses([{ id: 'ok', account: { acct: 'alice@mastodon.social',
      avatar: 'https://files.mastodon.social/accounts/alice.png' } }] as never)[0].avatar)
      .toBe('https://files.mastodon.social/accounts/alice.png');
  });

  test('never derives an avatar from actor ID, handle or unsupported icon value', () => {
    const actor = { id: 'https://example.org/users/alice', type: 'Person',
      preferredUsername: 'alice', icon: { type: 'Image', url: 'javascript:alert(1)' } };
    expect(activityPubImageUrl(actor.icon)).toBeUndefined();
    expect(actorToAuthor(actor, 'activitypub')?.avatar).toBeUndefined();
    expect(profileFromActor(actor)?.avatar).toBeUndefined();
  });
});
