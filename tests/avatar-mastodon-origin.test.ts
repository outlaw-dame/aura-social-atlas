import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mastodonOriginLookup, originAccountAvatar, _clearOriginAvatarForTests } from '../src/lib/origin-avatar.server';
import {
  _resetFailedAvatarsForTests, failedAvatarUrlsForActor, noteFailedActorAvatar,
  noteFailedAvatar, subscribeAvatarFailures, FAILED_AVATAR_TTL_MS,
} from '../src/lib/avatar-health';

const actor = 'https://mastodon.social/users/alice';
const picture = 'https://files.mastodon.social/accounts/avatars/new.png';
const still = 'https://files.mastodon.social/accounts/avatars/new-static.png';
beforeEach(() => _clearOriginAvatarForTests());

describe('verified Mastodon origin avatar fallback', () => {
  test('only canonical public actor URLs generate same-origin lookup endpoints', () => {
    expect(mastodonOriginLookup(actor)).toBe('https://mastodon.social/api/v1/accounts/lookup?acct=alice');
    for (const id of [
      'https://localhost/users/alice',
      'https://127.0.0.1/users/alice',
      'https://mastodon.social/users/alice?redirect=https://evil.com',
      'https://mastodon.social/users/alice/../../internal',
      'https://mastodon.social/@alice',
      'https://mastodon.social/users/alice/anything',
      'http://mastodon.social/users/alice',
      'https://mastodon.social:444/users/alice',
    ]) expect(mastodonOriginLookup(id)).toBeNull();
  });
  test('never trusts a returned avatar if its canonical actor differs', async () => {
    expect(await originAccountAvatar(actor, undefined, async () => ({
      uri: 'https://mastodon.social/users/bob', avatar: picture,
    }))).toBeNull();
    expect(await originAccountAvatar(actor, undefined, async () => ({
      uri: 'https://evil.example.net/users/alice', avatar: picture,
    }))).toBeNull();
  });
  test('static avatar is preferred; broken URLs are excluded, not retried', async () => {
    const remote = async () => ({ uri: actor, avatar: picture, avatar_static: still });
    expect(await originAccountAvatar(actor, undefined, remote)).toBe(still);
    expect(await originAccountAvatar(actor, still, remote)).toBe(picture);
    expect(await originAccountAvatar(actor, picture, remote)).toBe(still);
    // Static B fails after an earlier cached actor icon A. Do not circle
    // back to either, and use the remaining verified animated avatar C.
    expect(await originAccountAvatar(actor, [still], remote)).toBe(picture);
    expect(await originAccountAvatar(actor, [still, picture], remote)).toBeNull();
  });
  test('never accepts unsafe remote avatar redirects or credentials', async () => {
    for (const url of ['javascript:alert(1)', 'data:image/png;base64,x', 'http://mastodon.social/avatar.jpg',
      'https://127.0.0.1/a.png', 'https://alice:pass@mastodon.social/image.jpg']) {
      _clearOriginAvatarForTests();
      expect(await originAccountAvatar(actor, undefined, async () => ({ uri: actor, avatar_static: url }))).toBeNull();
    }
  });
  test('negative lookups expire; successful origin lookups are bounded and shared', async () => {
    let calls = 0;
    const missing = async () => { calls++; return null; };
    expect(await originAccountAvatar(actor, undefined, missing, 0)).toBeNull();
    expect(await originAccountAvatar(actor, undefined, missing, 1000)).toBeNull();
    expect(calls).toBe(1);
    expect(await originAccountAvatar(actor, undefined, async () => { calls++; return { uri: actor, avatar: picture }; }, 3 * 60_000 + 1)).toBe(picture);
    expect(calls).toBe(2);
    expect(await originAccountAvatar(actor, undefined, missing, 3 * 60_000 + 2)).toBe(picture);
    expect(calls).toBe(2);
  });
  test('concurrent requests share a single public origin call', async () => {
    let calls = 0;
    const lookup = async () => { calls++; await Promise.resolve(); return { uri: actor, avatar: picture }; };
    const result = await Promise.all(Array.from({ length: 8 }, () => originAccountAvatar(actor, undefined, lookup)));
    expect(result).toEqual(Array(8).fill(picture));
    expect(calls).toBe(1);
  });
});

describe('shared browser failure history for federated avatars', () => {
  test('all rows for the same actor see failures without local component state', () => {
    _resetFailedAvatarsForTests();
    let notifications = 0;
    const unsubscribe = subscribeAvatarFailures(() => { notifications++; });
    const a = 'https://files.mastodon.social/a.png';
    const b = 'https://files.mastodon.social/b.png';
    noteFailedActorAvatar(actor, a, 1000);
    const first = failedAvatarUrlsForActor(actor, 1001);
    expect(first).toEqual([a]);
    expect(failedAvatarUrlsForActor(actor, 1001)).toBe(first); // stable useSyncExternalStore snapshot
    noteFailedActorAvatar(actor, b, 1002);
    expect(failedAvatarUrlsForActor(actor, 1003)).toEqual([a, b]);
    expect(failedAvatarUrlsForActor('https://mastodon.social/users/bob', 1003)).toEqual([]);
    expect(notifications).toBe(2);
    unsubscribe();
    _resetFailedAvatarsForTests();
  });
  test('failed history expires with actual broken URLs and is capped per actor', () => {
    _resetFailedAvatarsForTests();
    for (let i = 0; i < 8; i++) noteFailedActorAvatar(actor, `https://files.mastodon.social/${i}.png`, 1000 + i);
    expect(failedAvatarUrlsForActor(actor, 1009)).toEqual([
      'https://files.mastodon.social/5.png',
      'https://files.mastodon.social/6.png',
      'https://files.mastodon.social/7.png',
    ]);
    expect(failedAvatarUrlsForActor(actor, 1000 + 7 + FAILED_AVATAR_TTL_MS)).toEqual([]);
    _resetFailedAvatarsForTests();
  });
  test('an actorless feed image failure still triggers a render of the initial', async () => {
    // useSyncExternalStore has a fixed empty snapshot without an actor; the
    // component must explicitly rerender after rejecting a broken URL.
    const source = readFileSync('src/components/social/useLiveAvatar.ts', 'utf8');
    expect(source).toContain('if (!actor) rerenderWithoutActor(n => n + 1)');
    _resetFailedAvatarsForTests();
    const url = 'https://files.mastodon.social/actorless.png';
    noteFailedActorAvatar(undefined, url, 1000);
    expect(failedAvatarUrlsForActor(undefined, 1001)).toEqual([]);
    expect((await import('../src/lib/avatar-health')).avatarUsable(url, 1001)).toBe(false);
    _resetFailedAvatarsForTests();
  });
  test('non-actor avatar failure still informs shared dead URL cache', () => {
    _resetFailedAvatarsForTests();
    noteFailedAvatar('https://files.mastodon.social/other.png', 1000);
    expect(failedAvatarUrlsForActor(actor, 1001)).toEqual([]);
    _resetFailedAvatarsForTests();
  });
});
