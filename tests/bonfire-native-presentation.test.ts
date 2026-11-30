import { describe, expect, test } from 'bun:test';
import { mergeNativeBonfirePages, nextNativeHomeCursor, reconcileNativeContinuationStatus, scopedNativeDetails, selectBonfireHome, shouldRequestNativeBonfireHome } from '../src/lib/bonfire-native-presentation';
import type { FedizenHome } from '../src/lib/fedizen.functions';
import type { NativeBonfireSnapshot } from '../src/lib/bonfire-private.functions';

const rest: FedizenHome = {
  connected: true,
  accountHandle: 'alice',
  nativeReadEnabled: true,
  posts: [{ id: 'rest-1', author: 'REST author', handle: '@rest', paragraphs: ['existing'], url: 'https://fedizen.net/1' }],
  notices: [{ id: 'rest-notice', type: 'mention', author: 'REST actor', text: 'mentioned you' }],
};

const native: NativeBonfireSnapshot = {
  status: 'available',
  identity: { accountId: 'identity-1', user: {
    id: 'bonfire-user',
    character: { username: 'alice', canonicalUri: 'https://fedizen.net/users/alice' },
    profile: { name: 'Alice', icon: null },
  } },
  restAccountHandle: 'alice',
  posts: [{ id: 'native-1', author: 'Bonfire author', handle: '@bonfire', paragraphs: ['native'], url: 'https://fedizen.net/2' }],
  notices: [{ id: 'native-notice', verb: 'Like', actor: 'Native actor' }],
  homeEndCursor: 'cursor',
  homeHasNextPage: true,
  notificationEndCursor: null,
  notificationHasNextPage: false,
};

describe('Atlas native Bonfire presentation gate', () => {
  test('uses genuine Bonfire content only after server confirms account identity', () => {
    const view = selectBonfireHome(rest, native);
    expect(view.source).toBe('native');
    expect(view.posts.map(p => p.id)).toEqual(['native-1']);
    // Activity keeps the REST notifications (faces, post links, wording); GraphQL's carry only a verb and a name.
    expect(view.notices).toEqual(rest.notices);
    expect(view.endCursor).toBe('cursor');
    expect(view.hasNextPage).toBe(true);
    expect(view.profile?.character?.username).toBe('alice');
  });

  test('a mismatched linked account cannot replace the REST content', () => {
    const view = selectBonfireHome(rest, { ...native, restAccountHandle: 'someone-else' });
    expect(view.source).toBe('rest');
    expect(view.posts).toEqual(rest.posts);
    expect(view.notices).toEqual(rest.notices);
    expect(view.profile).toBeNull();
  });

  test('native data never appears for a disconnected Atlas account', () => {
    const view = selectBonfireHome({ ...rest, connected: false }, native);
    expect(view.source).toBe('rest');
    expect(view.posts).toEqual(rest.posts);
  });

  test('disabled, denied, unavailable or incomplete native reads cannot silently replace REST', () => {
    for (const status of ['disabled', 'disconnected', 'authorization-required', 'identity-unverified', 'unavailable'] as const) {
      const view = selectBonfireHome(rest, { ...native, status });
      expect(view.source).toBe('rest');
      expect(view.posts).toEqual(rest.posts);
    }
    expect(selectBonfireHome(rest).posts).toEqual(rest.posts);
    expect(selectBonfireHome({ ...rest, nativeReadEnabled: false }, native).source).toBe('rest');
  });

  test('stale native pages must never survive failed REST grant or provider reads', () => {
    for (const error of ['expired', 'needs-permission', 'unavailable'] as const) {
      const failed = { ...rest, error, posts: [] };
      expect(selectBonfireHome(failed, native).source).toBe('rest');
      expect(selectBonfireHome(failed, native).posts).toEqual([]);
      expect(mergeNativeBonfirePages(failed, [native])).toBeUndefined();
    }
  });

  test('native entry does not override REST if linked handle is missing', () => {
    expect(selectBonfireHome(rest, { ...native, restAccountHandle: null }).source).toBe('rest');
    expect(selectBonfireHome({ ...rest, accountHandle: null }, native).source).toBe('rest');
  });
});

describe('Native GraphQL rollout avoids unnecessary authenticated requests', () => {
  test('default, disconnected, expired, and unsigned-in states never query native', () => {
    expect(shouldRequestNativeBonfireHome(true, { ...rest, nativeReadEnabled: undefined })).toBe(false);
    expect(shouldRequestNativeBonfireHome(true, undefined)).toBe(false);
    expect(shouldRequestNativeBonfireHome(false, { ...rest, nativeReadEnabled: true })).toBe(false);
    expect(shouldRequestNativeBonfireHome(true, { ...rest, connected: false, nativeReadEnabled: true })).toBe(false);
    expect(shouldRequestNativeBonfireHome(true, { ...rest, nativeReadEnabled: true, error: 'expired' })).toBe(false);
    expect(shouldRequestNativeBonfireHome(true, { ...rest, nativeReadEnabled: true, error: 'needs-permission' })).toBe(false);
    expect(shouldRequestNativeBonfireHome(true, { ...rest, nativeReadEnabled: true, error: 'unavailable' })).toBe(false);
    expect(shouldRequestNativeBonfireHome(true, { ...rest, nativeReadEnabled: false })).toBe(false);
  });

  test('an explicitly operator-enabled authenticated connection may query native', () => {
    expect(shouldRequestNativeBonfireHome(true, { ...rest, nativeReadEnabled: true })).toBe(true);
  });
});

describe('Native Home cursor and account-scoped pagination', () => {
  const next = (id: string, after: string | null, more: boolean): NativeBonfireSnapshot => ({
    ...native,
    posts: [{ ...native.posts[0], id }],
    notices: [],
    homeEndCursor: after,
    homeHasNextPage: more,
  });

  test('appends distinct posts in page order, deduplicates overlaps and keeps first-page notifications', () => {
    const second = { ...next('native-2', 'cursor-2', true), posts: [
      native.posts[0],
      { ...native.posts[0], id: 'native-2' },
    ] };
    const result = mergeNativeBonfirePages(rest, [native, second]);
    expect(result?.posts.map(p => p.id)).toEqual(['native-1', 'native-2']);
    expect(result?.notices).toEqual(native.notices);
    expect(result?.homeEndCursor).toBe('cursor-2');
    expect(nextNativeHomeCursor([native, second], [null, 'cursor'])).toBe('cursor-2');
  });

  test('deduplicates a boost and its original across pages by provider status ID', () => {
    const boosted = { ...native, posts: [{ ...native.posts[0], id: 'boost-activity', statusId: 'shared-status', boostedBy: 'Friend' }] };
    const original = { ...native, posts: [{ ...native.posts[0], id: 'create-activity', statusId: 'shared-status' }], homeEndCursor: 'next', homeHasNextPage: false };
    const result = mergeNativeBonfirePages(rest, [boosted, original]);
    expect(result?.posts.map(p => p.id)).toEqual(['boost-activity']);
    expect(result?.posts[0]?.boostedBy).toBe('Friend');
  });

  test('upgrades an unhydrated original to later REST details without moving its Activity ID or boost', () => {
    const first = { ...native, posts: [{
      ...native.posts[0], id: 'boost-activity', statusRef: 'original-status',
      boostedBy: 'Friend', booster: { name: 'Friend', acct: 'friend@fedizen.net' },
      paragraphs: ['GraphQL-only preview'],
    }] };
    const second = { ...native, posts: [{
      ...native.posts[0], id: 'create-activity', statusId: 'original-status',
      paragraphs: ['Full hydrated REST content'], liked: true,
      counts: { replies: 8, boosts: 2, likes: 10 },
    }], homeEndCursor: 'next' };
    const result = mergeNativeBonfirePages(rest, [first, second]);
    expect(result?.posts).toHaveLength(1);
    expect(result?.posts[0]).toMatchObject({
      id: 'boost-activity',
      statusId: 'original-status',
      boostedBy: 'Friend',
      booster: { name: 'Friend', acct: 'friend@fedizen.net' },
      paragraphs: ['Full hydrated REST content'],
      liked: true,
      counts: { replies: 8, boosts: 2, likes: 10 },
    });
    expect(result?.posts[0]?.statusRef).toBeUndefined();
  });

  test('a later relay cannot replace the first person boost attribution', () => {
    const first = { ...native, posts: [{
      ...native.posts[0], id: 'person-boost', statusRef: 'status-x',
      boostedBy: 'Alice', booster: { name: 'Alice', acct: 'alice@fedizen.net' },
    }] };
    const later = { ...native, posts: [{
      ...native.posts[0], id: 'relay-boost', statusId: 'status-x',
      relayed: { kind: 'instance' as const, value: 'lemmy.world' },
      paragraphs: ['Fully hydrated'],
    }] };
    const merged = mergeNativeBonfirePages(rest, [first, later])!.posts[0];
    expect(merged).toMatchObject({
      id: 'person-boost', statusId: 'status-x', boostedBy: 'Alice',
      booster: { name: 'Alice', acct: 'alice@fedizen.net' },
      paragraphs: ['Fully hydrated'],
    });
    expect(merged.relayed).toBeUndefined();
  });

  test('a later person boost cannot fabricate attribution for an earlier original', () => {
    const first = { ...native, posts: [{
      ...native.posts[0], id: 'original-create', statusRef: 'status-y',
      paragraphs: ['Original preview'],
    }] };
    const later = { ...native, posts: [{
      ...native.posts[0], id: 'later-person-boost', statusId: 'status-y',
      boostedBy: 'Bob', booster: { name: 'Bob', acct: 'bob@fedizen.net' },
      paragraphs: ['Full original body'],
    }] };
    const merged = mergeNativeBonfirePages(rest, [first, later])!.posts[0];
    expect(merged).toMatchObject({ id: 'original-create', statusId: 'status-y', paragraphs: ['Full original body'] });
    expect(merged.boostedBy).toBeUndefined();
    expect(merged.booster).toBeUndefined();
    expect(merged.relayed).toBeUndefined();
  });

  test('an earlier relay keeps its source even if a later hydrated person-boost is received', () => {
    const first = { ...native, posts: [{
      ...native.posts[0], id: 'relay-first', statusRef: 'status-z',
      relayed: { kind: 'instance' as const, value: 'lemmy.world' },
    }] };
    const later = { ...native, posts: [{
      ...native.posts[0], id: 'person-later', statusId: 'status-z',
      boostedBy: 'Charlie', booster: { name: 'Charlie' },
      paragraphs: ['Rest details'],
    }] };
    const merged = mergeNativeBonfirePages(rest, [first, later])!.posts[0];
    expect(merged.id).toBe('relay-first');
    expect(merged.relayed).toEqual({ kind: 'instance', value: 'lemmy.world' });
    expect(merged.boostedBy).toBeUndefined();
    expect(merged.booster).toBeUndefined();
    expect(merged.paragraphs).toEqual(['Rest details']);
  });

  test('preserves earlier fully hydrated representation when later duplicate is partial', () => {
    const first = { ...native, posts: [{
      ...native.posts[0], id: 'first-activity', statusId: 'same-status', paragraphs: ['Hydrated content'], liked: true,
    }] };
    const second = { ...native, posts: [{
      ...native.posts[0], id: 'later-activity', statusRef: 'same-status', paragraphs: [],
    }] };
    const result = mergeNativeBonfirePages(rest, [first, second]);
    expect(result?.posts).toHaveLength(1);
    expect(result?.posts[0]?.id).toBe('first-activity');
    expect(result?.posts[0]?.paragraphs).toEqual(['Hydrated content']);
    expect(result?.posts[0]?.liked).toBe(true);
  });

  test('different posts sharing a link URL remain separate native activities', () => {
    const first = { ...native, posts: [{ ...native.posts[0], id: 'a', statusId: 'a', url: 'https://news.example.org/story' }] };
    const second = { ...native, posts: [{ ...native.posts[0], id: 'b', statusId: 'b', url: 'https://news.example.org/story' }], homeEndCursor: 'next' };
    expect(mergeNativeBonfirePages(rest, [first, second])?.posts.map(p => p.id)).toEqual(['a', 'b']);
  });

  test('does not serve a page if the user, REST handle, or session connection changed', () => {
    const other = next('other', null, false);
    expect(mergeNativeBonfirePages(rest, [native, { ...other, restAccountHandle: 'bob' }])).toBeUndefined();
    expect(mergeNativeBonfirePages(rest, [native, {
      ...other, identity: { ...native.identity!, user: { ...native.identity!.user!, id: 'different-user' } },
    }])).toBeUndefined();
    expect(mergeNativeBonfirePages({ ...rest, accountHandle: 'bob' }, [native])).toBeUndefined();
    expect(mergeNativeBonfirePages({ ...rest, connected: false }, [native])).toBeUndefined();
    expect(mergeNativeBonfirePages({ ...rest, nativeReadEnabled: false }, [native])).toBeUndefined();
    expect(mergeNativeBonfirePages(rest, [native, { ...other, status: 'authorization-required' }])).toBeUndefined();
  });

  test('stops at the end, on repeated cursors, and after the bounded page limit', () => {
    expect(nextNativeHomeCursor([next('last', null, false)], [null])).toBeUndefined();
    expect(nextNativeHomeCursor([next('broken', null, true)], [null])).toBeUndefined();
    expect(nextNativeHomeCursor([native], [null, 'cursor'])).toBeUndefined();
    expect(nextNativeHomeCursor([native, { ...next('n2', 'cursor-2', true), restAccountHandle: 'other' }], [null, 'cursor'])).toBeUndefined();
    const pages = Array.from({ length: 40 }, (_, i) => next(String(i), 'cursor-' + i, true));
    const cursors = [null, ...Array.from({ length: 39 }, (_, i) => 'previous-' + i)];
    expect(nextNativeHomeCursor(pages.slice(0, 10), cursors.slice(0, 10))).toBe('cursor-9');
    expect(nextNativeHomeCursor(pages, cursors)).toBeUndefined();
  });

  test('refuses pages that share a handle but resolve to another Bonfire actor', () => {
    const changed = { ...next('other', 'next', true),
      identity: { ...native.identity!, user: { ...native.identity!.user!, id: 'different-user' } },
    };
    expect(nextNativeHomeCursor([native, changed], [null, 'cursor'])).toBeUndefined();
  });

  test('missing and disabled initial native reads remain REST-only', () => {
    expect(mergeNativeBonfirePages(rest, [])).toBeUndefined();
    expect(selectBonfireHome(rest, mergeNativeBonfirePages(rest, [])).source).toBe('rest');
    expect(mergeNativeBonfirePages(rest, [{ ...native, status: 'disabled' }])?.status).toBe('disabled');
    expect(selectBonfireHome(rest,
      mergeNativeBonfirePages(rest, [{ ...native, status: 'disabled' }])).source).toBe('rest');
  });
});

describe('Revoked server-side native visibility invalidates cached presentation', () => {

  test('unverified Atlas owner grant hides REST and native immediately, not after effect', () => {
    const unverified: NativeBonfireSnapshot = { ...native, status: 'authorization-unverified' };
    const selected = selectBonfireHome(rest, unverified);
    expect(selected.source).toBe('rest');
    expect(selected.posts).toEqual([]);
    expect(selected.notices).toEqual([]);
    expect(selected.profile).toBeNull();
    const reconciled = reconcileNativeContinuationStatus(rest, 'authorization-unverified')!;
    expect(reconciled.connected).toBe(true); // not falsely diagnosed as disconnected
    expect(reconciled.posts).toEqual([]);
    expect(reconciled.notices).toEqual([]);
    expect(reconciled.nativeReadEnabled).toBe(false);
    expect(shouldRequestNativeBonfireHome(true, reconciled)).toBe(false);
  });


  test('operator disables native during continuation: old cached native posts disappear', () => {
    const revoked = reconcileNativeContinuationStatus(rest, 'disabled')!;
    expect(revoked.nativeReadEnabled).toBe(false);
    expect(selectBonfireHome(revoked, native).source).toBe('rest');
    expect(mergeNativeBonfirePages(revoked, [native])).toBeUndefined();
    expect(shouldRequestNativeBonfireHome(true, revoked)).toBe(false);
  });

  test('identity denial and explicit disconnection cannot preserve private native pages', () => {
    for (const status of ['authorization-required', 'identity-unverified'] as const) {
      const denied = reconcileNativeContinuationStatus(rest, status)!;
      expect(selectBonfireHome(denied, native).source).toBe('rest');
      expect(shouldRequestNativeBonfireHome(true, denied)).toBe(false);
    }
    const disconnected = reconcileNativeContinuationStatus(rest, 'disconnected')!;
    expect(disconnected.connected).toBe(false);
    expect(disconnected.accountHandle).toBeNull();
    expect(disconnected.posts).toEqual([]);
    expect(disconnected.notices).toEqual([]);
    expect(selectBonfireHome(disconnected, native).source).toBe('rest');
  });

  test('transient upstream failure cannot silently disconnect a real REST account', () => {
    expect(reconcileNativeContinuationStatus(rest, 'unavailable')).toBe(rest);
    expect(reconcileNativeContinuationStatus(rest, 'available')).toBe(rest);
    expect(reconcileNativeContinuationStatus(undefined, 'disabled')).toBeUndefined();
  });
});

// These checks are synchronous: an effect-driven clear after paint is too late.
describe('Native detail state authorization scoping', () => {
  test('same actor/status reference from another account or renewed grant cannot reuse old bodies', () => {
    const cached = { scope: 'owner-a:grant-1:fence-2:epoch-3',
      posts: { s1: { id: 'secret', paragraphs: ['old body'] } } };
    expect(scopedNativeDetails(cached, cached.scope)).toBe(cached.posts);
    expect(scopedNativeDetails(cached, 'owner-b:grant-1:fence-2:epoch-3')).toEqual({});
    expect(scopedNativeDetails(cached, 'owner-a:grant-2:fence-2:epoch-3')).toEqual({});
    expect(scopedNativeDetails(cached, 'owner-a:grant-1:fence-3:epoch-3')).toEqual({});
    expect(scopedNativeDetails(cached, 'owner-a:grant-1:fence-2:epoch-4')).toEqual({});
  });
});
