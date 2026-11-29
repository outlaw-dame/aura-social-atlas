import { describe, expect, test } from 'bun:test';
import { activityPubImageUrl, actorToAuthor } from '../src/lib/article-author';
import { profileFromActor } from '../src/lib/fedi-profile';
import { avatarUsable, noteFailedAvatar, _resetFailedAvatarsForTests, FAILED_AVATAR_TTL_MS, MAX_FAILED_AVATARS } from '../src/lib/avatar-health';

const actor = {
  id: 'https://lemmy.world/u/alice',
  type: 'Person', preferredUsername: 'alice', name: 'Alice',
  icon: { type: 'Image', url: { type: 'Link', href: 'https://lemmy.world/pictrs/image/alice.jpg' } },
};

describe('Lemmy ActivityPub actor images', () => {
  test('normalizes direct Image.url, Link.href, nested Link objects, and skips malformed first icons', () => {
    const url = 'https://lemmy.world/pictrs/image/alice.jpg';
    expect(activityPubImageUrl(actor.icon)).toBe(url);
    expect(activityPubImageUrl({ type: 'Image', url })).toBe(url);
    expect(activityPubImageUrl({ type: 'Link', href: url })).toBe(url);
    expect(activityPubImageUrl({ type: 'Image', url: 'http://unsafe.example.org/x.jpg', href: url })).toBe(url);
    expect(activityPubImageUrl(url)).toBe(url);
    expect(activityPubImageUrl([{ type: 'Image', url: 'http://lemmy.world/insecure.png' }, actor.icon])).toBe(url);
  });
  test('never allows unsafe image URLs or accepts an arbitrary nested object', () => {
    for (const image of [
      'javascript:alert(1)', 'data:image/png;base64,broken', 'http://lemmy.world/a.jpg',
      'https://127.0.0.1/a.jpg', 'https://localhost/a.jpg', 'https://example.invalid/a.jpg',
      { url: { type: 'Link', href: 'http://lemmy.world/a.jpg' } }, { url: { foo: 'https://lemmy.world/other' } },
    ]) expect(activityPubImageUrl(image)).toBeUndefined();
  });
  test('author attribution and profile agree on the same nested Lemmy avatar', () => {
    const url = 'https://lemmy.world/pictrs/image/alice.jpg';
    expect(actorToAuthor(actor, 'activitypub')?.avatar).toBe(url);
    expect(profileFromActor(actor)?.avatar).toBe(url);
  });
});

describe('browser avatar failure recovery', () => {
  test('a broken URL expires and a new URL can load immediately', () => {
    _resetFailedAvatarsForTests();
    const old = 'https://lemmy.world/pictrs/image/old.jpg';
    const fresh = 'https://lemmy.world/pictrs/image/new.jpg';
    noteFailedAvatar(old, 1000);
    expect(avatarUsable(old, 1001)).toBe(false);
    expect(avatarUsable(fresh, 1001)).toBe(true);
    expect(avatarUsable(old, 1000 + FAILED_AVATAR_TTL_MS)).toBe(true);
  });
  test('failed URL tracking is bounded and evicts the oldest, not all avatars', () => {
    _resetFailedAvatarsForTests();
    for (let i = 0; i <= MAX_FAILED_AVATARS; i++) noteFailedAvatar(`https://lemmy.world/pictrs/${i}.jpg`, 1000);
    expect(avatarUsable('https://lemmy.world/pictrs/0.jpg', 1001)).toBe(true);
    expect(avatarUsable('https://lemmy.world/pictrs/500.jpg', 1001)).toBe(false);
    _resetFailedAvatarsForTests();
  });
});
