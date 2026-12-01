import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { bodylessProviderDenial } from '../src/lib/durable-owner-grant.server';
import { clearDeviceFeedCache, deviceCacheEpoch } from '../src/lib/device-feed-cache';
import { evictRefusedOwnerRead, isOwnerDeviceFeedQuery } from '../src/lib/device-cache-policy';

const A = 'ed0d9bc4-b02c-49d4-8abf-b361d2ea281f';
const B = '9cfb51ac-0de2-4a7b-bec7-7a4ca4f1e85b';
const read = (path: string) => readFileSync(path, 'utf8');
const handler = (source: string, name: string) => {
  const from = source.indexOf('export const ' + name + ' = ');
  expect(from).toBeGreaterThan(-1);
  const to = source.indexOf('\n  });', from);
  expect(to).toBeGreaterThan(from);
  return source.slice(from, to + 6);
};

describe('Phase 14 private owner read families', () => {
  test('all private endpoints derive owner from authenticated context and pass one batch gate', () => {
    const source = read('src/lib/fedizen.functions.ts');
    const endpoints = [
      'getGroupedNotifications', 'getForYou', 'getFollowRequests',
      'getFedizenCircles', 'getFedizenAudiences', 'getFedizenCircleMembers',
      'getFedizenBlocks', 'getMutedAccounts',
      'getFedizenTagFeed', 'getFollowedTags', 'getLikedPosts',
      'getWhoReacted', 'searchFedizenPosts', 'getFedizenPostSource',
    ];
    for (const name of endpoints) {
      const sourceHandler = handler(source, name);
      expect(sourceHandler).toContain('assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId)');
      expect(sourceHandler).toContain('witnessedPrivateRead(context.userId,');
      expect(sourceHandler).toContain('authorization-unverified');
      // No direct private content is returned after the whole-batch witness
      // rejects the owner: the shared helper maps errors to bodyless shapes.
      expect(sourceHandler).toContain('error => (');
    }
    const helper = source.slice(source.indexOf('async function witnessedPrivateRead'),
      source.indexOf('/** Your Fedizen bookmarks'));
    expect(helper).toContain('authorizedOwnerReadBatch(ownerId, token, read');
    expect(helper).toContain('denialOf: bodylessProviderDenial');
    expect(helper).toContain("batch.superseded ? 'unavailable' : 'authorization-unverified'");
  });

  test('notification and older For You reads reject unchecked process microcache responses', () => {
    const source = read('src/lib/fedizen.functions.ts');
    const groups = handler(source, 'getGroupedNotifications');
    expect(groups).toContain('/api/v2/notifications?limit=40');
    expect(groups).toContain('{ freshProvider: true }');
    expect(read('src/components/social/useNotificationGroups.ts')).toContain('retry: false');
    expect(groups).toContain('witnessedPrivateRead(context.userId, t.access_token');
    const foryou = handler(source, 'getForYou');
    expect(foryou).toContain('const denied = [home.status, followed.status]');
    expect(foryou).toContain('const tagDenial = tagFeeds.map(t => t.status)');
    expect(foryou).toContain('if (data.older) return olderForYou(c.token, data.older)');
    const older = source.slice(source.indexOf('async function olderForYou('),
      source.indexOf('/** The hashtags the person follows'));
    expect(older).toContain("const denied = [home?.status, ...tagFeeds.map(t => t.status)]");
    expect((older.match(/freshProvider: true/g) ?? []).length).toBe(2);
  });

  test('personalized search rejects an owner denial from any parallel query', () => {
    const source = read('src/lib/fedizen.functions.ts');
    const search = handler(source, 'searchFedizenPosts');
    expect(search).toContain('runs.map(r => r?.status).find(status => status === 401 || status === 403)');
    expect(search).toContain('if (denied) return { posts: [], error: problem(denied) }');
    const tag = handler(source, 'getFedizenTagFeed');
    expect(tag).toContain('data.max, true');
    expect(tag).toContain('witnessedPrivateRead(context.userId, c.token');
    const ownSource = handler(source, 'getFedizenPostSource');
    expect(ownSource).toContain('connection(context.userId, true)');
    expect(ownSource).toContain('}, error => ({ ok: false, error }))');
  });

  test('a simulated unread older Activity grant refusal discards only the acting owner cache', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keyA = ['fedizen-notification-groups', A, 'all'];
    const keyB = ['fedizen-notification-groups', B, 'all'];
    const old = { pages: [{ groups: [{ id: 'private' }] }], pageParams: [null] };
    qc.setQueryData(keyA, old);
    qc.setQueryData(keyB, old);
    const epoch = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, epoch, 'fedizen-notification-groups:all', {
      groups: [], error: 'authorization-unverified' as const,
    });
    expect(qc.getQueryData(keyA)).toBeUndefined();
    expect(qc.getQueryData(keyB)).toEqual(old);
    qc.clear();
  });

  test('owner-only query selector includes account lists but never an unrelated owner', () => {
    for (const family of [
      'fedizen-notification-groups', 'fedizen-follow-requests',
      'fedizen-messages', 'fedizen-circles', 'fedizen-circle',
      'fedizen-circles-with', 'fedizen-audiences',
      'fedizen-blocks', 'fedizen-mutes', 'fedizen-followed-tags',
      'fedizen-who-reacted', 'fedizen-liked', 'fedizen-post-source',
    ]) {
      expect(isOwnerDeviceFeedQuery([family, A, 'cursor'], A)).toBe(true);
      expect(isOwnerDeviceFeedQuery([family, B], A)).toBe(false);
    }
    expect(isOwnerDeviceFeedQuery(['content-filters', A], A)).toBe(false);
  });

  test('client readers recheck owner cache epoch before accepting an authorization refusal', () => {
    for (const [path, snippets] of [
      ['src/components/social/useNotificationGroups.ts', [
        'const epoch = deviceCacheEpoch(uid)',
        "evictRefusedOwnerRead(qc, uid, epoch, 'fedizen-notification-groups:' + source(filter), result)",
        "if (pageParam && result.error) throw",
      ]],
      ['src/components/social/useFeeds.ts', [
        'const epoch = deviceCacheEpoch(id)',
        'evictRefusedOwnerRead(qc, id, epoch,',
      ]],
      ['src/components/social/useOwnPosts.ts', [
        'const epoch = deviceCacheEpoch(uid)',
        'evictRefusedOwnerRead(qc, uid, epoch,',
        'const response = await read({ data: { expectedAtlasUserId: owner, statusId: statusId! } })',
      ]],
      ['src/components/social/useFedizenLibrary.ts', [
        'const epoch = deviceCacheEpoch(id)',
        'evictRefusedOwnerRead(qc, id, epoch,',
      ]],
    ] as const) {
      const source = read(path);
      for (const snippet of snippets) expect(source).toContain(snippet);
    }
  });


  test('persistent owner denial clears once, not a recursively refetching cache loop', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ['fedizen-notification-groups', A, 'all'];
    qc.setQueryData(key, { pages: [{ groups: [{ id: 'private' }] }] });
    const first = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, first, 'fedizen-notification-groups:all', {
      groups: [], error: 'authorization-unverified',
    });
    const purged = deviceCacheEpoch(A);
    expect(purged).toBe(first + 1);
    expect(qc.getQueryData(key)).toBeUndefined();
    await evictRefusedOwnerRead(qc, A, purged, 'fedizen-notification-groups:all', {
      groups: [], error: 'authorization-unverified',
    });
    expect(deviceCacheEpoch(A)).toBe(purged);
    // A fresh authorized response releases the latch for the next
    // genuinely new revocation, still under the same signed-in owner.
    await evictRefusedOwnerRead(qc, A, purged, 'fedizen-notification-groups:all', { groups: [] });
    await evictRefusedOwnerRead(qc, A, purged, 'fedizen-notification-groups:all', {
      groups: [], error: 'expired',
    });
    expect(deviceCacheEpoch(A)).toBe(purged + 1);
    qc.clear();
  });


  test('late successful private bodies never escape a replaced owner-cache epoch', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const before = deviceCacheEpoch(A);
    const fresh = ['fedizen-tag-feed', A, 'new'];
    await clearDeviceFeedCache(A);
    qc.setQueryData(fresh, { posts: [{ id: 'new-grant' }] });
    await expect(evictRefusedOwnerRead(qc, A, before, 'fedizen-tag-feed:new',
      { posts: [{ id: 'retired-grant-private' }] })).rejects.toThrow('superseded');
    expect(qc.getQueryData(fresh)).toEqual({ posts: [{ id: 'new-grant' }] });
    qc.clear();
  });

  test('new unrelated revocation purges representations repopulated after an earlier denial', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ['fedizen-saved', A];
    const initial = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, initial, 'fedizen-notification-groups:all',
      { groups: [], error: 'needs-permission' });
    const afterFirst = deviceCacheEpoch(A);
    qc.setQueryData(key, { posts: [{ id: 'repopulated-private' }] });
    await evictRefusedOwnerRead(qc, A, afterFirst, 'fedizen-saved',
      { posts: [{ id: 'repopulated-private' }] });
    await evictRefusedOwnerRead(qc, A, afterFirst, 'fedizen-follow-requests',
      { people: [], error: 'expired' });
    expect(deviceCacheEpoch(A)).toBe(afterFirst + 1);
    expect(qc.getQueryData(key)).toBeUndefined();
    // A repeated Activity denial under the newest epoch does not recursively purge.
    await evictRefusedOwnerRead(qc, A, deviceCacheEpoch(A),
      'fedizen-notification-groups:all', { groups: [], error: 'needs-permission' });
    expect(deviceCacheEpoch(A)).toBe(afterFirst + 1);
    qc.clear();
  });

  test('missing For You sources cannot count as successful recovery', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const before = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, before, 'fedizen-foryou',
      { posts: [], missing: [], error: 'expired' });
    const deniedEpoch = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, deniedEpoch, 'fedizen-foryou',
      { posts: [], missing: ['following'] });
    await evictRefusedOwnerRead(qc, A, deniedEpoch, 'fedizen-foryou',
      { posts: [], missing: [], error: 'expired' });
    expect(deviceCacheEpoch(A)).toBe(deniedEpoch);
    // A complete provider-authorized recovery releases only this source.
    await evictRefusedOwnerRead(qc, A, deniedEpoch, 'fedizen-foryou',
      { posts: [], missing: [] });
    await evictRefusedOwnerRead(qc, A, deniedEpoch, 'fedizen-foryou',
      { posts: [], missing: [], error: 'expired' });
    expect(deviceCacheEpoch(A)).toBe(deniedEpoch + 1);
    qc.clear();
  });

  test('disconnected message result is a bodyless owner refusal, not an authorized empty snapshot', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const source = read('src/lib/fedizen.functions.ts');
    const messages = handler(source, 'getFedizenMessages');
    expect(messages).toContain("if (!t) return { connected: false, conversations: [], error: 'not-connected' }");
    const before = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, before, 'fedizen-messages',
      { connected: false, conversations: [], error: 'not-connected' });
    expect(deviceCacheEpoch(A)).toBe(before + 1);
    // A disconnected empty result without an error must not release denial
    // or authorize a reconnect transition from another query.
    const epoch = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, epoch, 'fedizen-messages',
      { connected: false, conversations: [] });
    await evictRefusedOwnerRead(qc, A, epoch, 'fedizen-messages',
      { connected: false, conversations: [], error: 'not-connected' });
    expect(deviceCacheEpoch(A)).toBe(epoch);
    qc.clear();
  });

  test('partial For You body repopulation still triggers next distinct source revocation', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ['fedizen-foryou', A];
    await evictRefusedOwnerRead(qc, A, deviceCacheEpoch(A),
      'fedizen-notification-groups:all', { groups: [], error: 'needs-permission' });
    const firstEpoch = deviceCacheEpoch(A);
    // Fedizen Home succeeded but Groups timed out; its returned Home posts
    // are nevertheless private content cached by the For You consumer.
    const partial = { posts: [{ id: 'personal-post' }], missing: ['groups'] };
    await evictRefusedOwnerRead(qc, A, firstEpoch, 'fedizen-foryou', partial);
    qc.setQueryData(key, partial);
    await evictRefusedOwnerRead(qc, A, firstEpoch, 'fedizen-follow-requests',
      { people: [], error: 'expired' });
    expect(deviceCacheEpoch(A)).toBe(firstEpoch + 1);
    expect(qc.getQueryData(key)).toBeUndefined();
    qc.clear();
  });

  test('external epoch clear discards previous-generation refusal source markers', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await evictRefusedOwnerRead(qc, A, deviceCacheEpoch(A),
      'fedizen-notification-groups:all', { groups: [], error: 'expired' });
    await clearDeviceFeedCache(A); // another tab disconnect/reconnect
    await evictRefusedOwnerRead(qc, A, deviceCacheEpoch(A),
      'fedizen-messages', { conversations: [], error: 'not-connected' });
    const newEpoch = deviceCacheEpoch(A);
    const key = ['fedizen-saved', A];
    await evictRefusedOwnerRead(qc, A, newEpoch, 'fedizen-saved',
      { posts: [{ id: 'new-connection-private' }] });
    qc.setQueryData(key, { posts: [{ id: 'new-connection-private' }] });
    // The old Activity marker must NOT prevent this new-epoch denial purge.
    await evictRefusedOwnerRead(qc, A, newEpoch,
      'fedizen-notification-groups:all', { groups: [], error: 'expired' });
    expect(deviceCacheEpoch(A)).toBe(newEpoch + 1);
    expect(qc.getQueryData(key)).toBeUndefined();
    qc.clear();
  });

  test('previously denied source that republished partial bodies must purge on renewed denial', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await evictRefusedOwnerRead(qc, A, deviceCacheEpoch(A), 'fedizen-foryou',
      { posts: [], missing: [], error: 'expired' });
    const epoch = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, epoch, 'fedizen-foryou',
      { posts: [{ id: 'partial-private' }], missing: ['groups'] });
    await evictRefusedOwnerRead(qc, A, epoch, 'fedizen-foryou',
      { posts: [], missing: [], error: 'expired' });
    expect(deviceCacheEpoch(A)).toBe(epoch + 1);
    qc.clear();
  });

  test('successful Home bodies are tracked before a new private-source revocation', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const source = read('src/components/social/useFedizen.ts');
    expect(source).toContain("evictRefusedOwnerRead(qc, id, issuedEpoch, 'fedizen-home', answer)");
    expect(source).toContain("evictRefusedOwnerRead(qc, id, epoch, 'bonfire-native-home',");
    expect(source).toContain('posts: response.posts, notices: response.notices');
    expect(source).toContain("evictRefusedOwnerRead(qc, id, epoch, 'bonfire-native-home:older',");
    expect(source).toContain('posts: page.posts');
    expect(source).toContain('Native continuation owner generation superseded');
    expect(source).toContain("'bonfire-native-details',");
    const before = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, before, 'fedizen-notification-groups:all',
      { groups: [], error: 'needs-permission' });
    const epoch = deviceCacheEpoch(A);
    const home = { connected: true, posts: [{ id: 'private-home' }], notices: [] };
    await evictRefusedOwnerRead(qc, A, epoch, 'fedizen-home', home);
    qc.setQueryData(['fedizen-home', A], home);
    await evictRefusedOwnerRead(qc, A, epoch, 'fedizen-follow-requests',
      { people: [], error: 'expired' });
    expect(deviceCacheEpoch(A)).toBe(epoch + 1);
    expect(qc.getQueryData(['fedizen-home', A])).toBeUndefined();
    qc.clear();
  });

  test('provider-fresh Local first page and verified conditional snapshot track private repopulation', () => {
    const source = read('src/components/social/useFeeds.ts');
    const local = source.slice(source.indexOf('export function useLocalFeed()'));
    expect(local).toContain("await evictRefusedOwnerRead(qc, id, epoch, 'fedizen-local', response)");
    expect(local).toContain("await evictRefusedOwnerRead(qc, id, epoch, 'fedizen-local', fresh)");
    expect(local.indexOf('const fence = await readDeviceCacheFence(id)'))
      .toBeLessThan(local.indexOf("await evictRefusedOwnerRead(qc, id, epoch, 'fedizen-local', fresh)"));
    // Local's oldest cards still use a distinct per-request cursor gate.
    expect(local).toContain("'fedizen-local:older'");
  });

  test('plain and expanded search sources cannot incorrectly recover each other', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const source = read('src/components/social/useOwnPosts.ts');
    const search = source.slice(source.indexOf('export function useSearchPosts'),
      source.indexOf('export const sameAcct'));
    expect(search).toContain("'fedizen-search-posts:' + term + ':plain'");
    expect(search).toContain("'fedizen-search-posts:' + term + ':expanded:' + JSON.stringify(related)");
    const plain = 'fedizen-search-posts:hello:plain';
    const expanded = 'fedizen-search-posts:hello:expanded:["hello elsewhere"]';
    await evictRefusedOwnerRead(qc, A, deviceCacheEpoch(A), expanded,
      { posts: [], error: 'needs-permission' });
    const epoch = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, epoch, plain, { posts: [{ id: 'visible' }] });
    await evictRefusedOwnerRead(qc, A, epoch, expanded,
      { posts: [], error: 'needs-permission' });
    expect(deviceCacheEpoch(A)).toBe(epoch); // duplicate expanded refusal never cycles
    qc.clear();
  });

  test('conversation and moderated origin replies register owner body publication', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const source = read('src/components/social/useThread.ts');
    expect(source).toContain("'fedizen-thread:' + statusId");
    expect(source).toContain("'origin-replies:' + origin!.host + ':' + origin!.id");
    expect(source).toContain('await evictRefusedOwnerRead(qc, id!, dispatchedEpoch,');
    expect(source).toContain('await evictRefusedOwnerRead(qc, owner, epoch,');
    await evictRefusedOwnerRead(qc, A, deviceCacheEpoch(A),
      'fedizen-notification-groups:all', { groups: [], error: 'needs-permission' });
    const epoch = deviceCacheEpoch(A);
    const conversation = { posts: [{ id: 'private-message-body' }] };
    await evictRefusedOwnerRead(qc, A, epoch, 'fedizen-thread:thread-one', conversation);
    qc.setQueryData(['fedizen-thread', A, 'thread-one'], conversation);
    await evictRefusedOwnerRead(qc, A, epoch, 'fedizen-follow-requests',
      { people: [], error: 'expired' });
    expect(deviceCacheEpoch(A)).toBe(epoch + 1);
    expect(qc.getQueryData(['fedizen-thread', A, 'thread-one'])).toBeUndefined();
    qc.clear();
  });

  test('partial expanded search body is repopulation, never full authorization recovery', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const source = read('src/lib/fedizen.functions.ts');
    const search = handler(source, 'searchFedizenPosts');
    expect(search).toContain("missing: ['search' as const]");
    expect(search).toContain('runs.some(r => r?.status !== 200)');
    const key = 'fedizen-search-posts:term:expanded:["remote term"]';
    await evictRefusedOwnerRead(qc, A, deviceCacheEpoch(A), key,
      { posts: [], error: 'needs-permission' });
    const epoch = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, epoch, key,
      { posts: [{ id: 'partial-body' }], missing: ['search'] });
    await evictRefusedOwnerRead(qc, A, epoch, key,
      { posts: [], error: 'needs-permission' });
    expect(deviceCacheEpoch(A)).toBe(epoch + 1);
    qc.clear();
  });

  test('unrelated success cannot release a persistently denied Activity source', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = deviceCacheEpoch(A);
    await evictRefusedOwnerRead(qc, A, first, 'fedizen-notification-groups:all',
      { groups: [], error: 'needs-permission' });
    const after = deviceCacheEpoch(A);
    expect(after).toBe(first + 1);
    await evictRefusedOwnerRead(qc, A, after, 'fedizen-follow-requests',
      { people: [{ id: 'allowed' }] });
    await evictRefusedOwnerRead(qc, A, after, 'fedizen-notification-groups:all',
      { groups: [], error: 'needs-permission' });
    expect(deviceCacheEpoch(A)).toBe(after);
    await evictRefusedOwnerRead(qc, A, after, 'fedizen-notification-groups:all',
      { groups: [], error: 'rate-limited' });
    await evictRefusedOwnerRead(qc, A, after, 'fedizen-notification-groups:all',
      { groups: [], error: 'needs-permission' });
    expect(deviceCacheEpoch(A)).toBe(after);
    await evictRefusedOwnerRead(qc, A, after, 'fedizen-notification-groups:all', { groups: [] });
    await evictRefusedOwnerRead(qc, A, after, 'fedizen-notification-groups:all',
      { groups: [], error: 'expired' });
    expect(deviceCacheEpoch(A)).toBe(after + 1);
    qc.clear();
  });

  test('mounted Activity denial mixed with a successful private observer cannot cycle owner purges', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const startingEpoch = deviceCacheEpoch(A);
    let deniedReads = 0;
    let successfulReads = 0;
    const activity = new QueryObserver(qc, {
      queryKey: ['fedizen-notification-groups', A, 'all'],
      retry: false,
      queryFn: async () => {
        deniedReads++;
        const epoch = deviceCacheEpoch(A);
        return evictRefusedOwnerRead(qc, A, epoch, 'fedizen-notification-groups:all',
          { groups: [], error: 'needs-permission' as const });
      },
    });
    const followRequests = new QueryObserver(qc, {
      queryKey: ['fedizen-follow-requests', A],
      retry: false,
      queryFn: async () => {
        successfulReads++;
        const epoch = deviceCacheEpoch(A);
        return evictRefusedOwnerRead(qc, A, epoch, 'fedizen-follow-requests',
          { people: [{ id: 'allowed' }] });
      },
    });
    const unFollow = followRequests.subscribe(() => {});
    const unActivity = activity.subscribe(() => {});
    try {
      // Let the resetQueries-triggered concurrent queryFns settle. With the
      // old owner-wide latch this alternation could indefinitely re-purge.
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(successfulReads).toBeGreaterThan(0);
      expect(deniedReads).toBeGreaterThan(0);
      expect(deniedReads).toBeLessThan(5);
      expect(deviceCacheEpoch(A)).toBe(startingEpoch + 1);
    } finally {
      unActivity();
      unFollow();
      qc.clear();
    }
  });

  test('ambiguous provider denial shape containing private bodies is never trusted', () => {
    for (const body of [
      { people: [{ id: 'private' }] },
      { circles: [{ id: 'private' }] },
      { audiences: [{ id: 'private' }] },
      { tags: [{ id: 'private' }] },
      { groups: [{ id: 'private' }] },
    ]) {
      expect(bodylessProviderDenial({ error: 'expired', ...body })).toBeNull();
    }
    expect(bodylessProviderDenial({ groups: [], error: 'expired' })).toBe('expired');
    expect(bodylessProviderDenial({ people: [], error: 'needs-permission' })).toBe('needs-permission');
    expect(bodylessProviderDenial({ people: [], error: 'unavailable' })).toBeNull();
  });
});
