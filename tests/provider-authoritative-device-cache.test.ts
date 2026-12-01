import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { QueryClient } from '@tanstack/react-query';
import { discardUnverifiedFirstPage, evictRefusedOwnerRead, ownerFeedAuthorizationRefused } from '../src/lib/device-cache-policy';
import { clearDeviceFeedCache, deviceCacheEpoch } from '../src/lib/device-feed-cache';
import { localPageDigest, mayReuseFreshLocal } from '../src/lib/server-authoritative-local-sync';

const uid = '123e4567-e89b-42d3-a456-426614174000';
const other = '123e4567-e89b-42d3-a456-426614174001';
const grant = 'f74cc6d6-37d1-4468-8b27-6bde6ce93962';

const text = (path: string) => readFileSync(path, 'utf8');

describe('provider-authoritative, provisional device cache', () => {
  test('a second mount discards old renderable first-page data even if owner and OAuth grant are unchanged', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keys = {
      home: ['fedizen-home', uid], foryou: ['fedizen-foryou', uid], local: ['fedizen-local', uid],
    } as const;
    for (const key of Object.values(keys)) qc.setQueryData(key, { posts: [{ id: 'now-blocked' }] });
    const derived = [
      ['fedizen-home', uid, 'older', 'cursor'],
      ['fedizen-foryou', uid, 'older', 'cursor'],
      ['fedizen-local', uid, 'older', 'cursor'],
      ['bonfire-native-home', uid],
      ['bonfire-native-home', uid, 'pages'],
      ['bonfire-native-details', uid, 'status'],
    ] as const;
    for (const key of derived) qc.setQueryData(key, { posts: [{ id: 'now-blocked-older' }] });
    qc.setQueryData(['fedizen-circle-feed', uid, 'unrelated'], { posts: [{ id: 'keep-other-feed' }] });
    qc.setQueryData(['bonfire-native-home', other], { posts: [{ id: 'other-owner-native' }] });
    qc.setQueryData(['fedizen-home', other], { posts: [{ id: 'other-owner' }] });
    qc.setQueryData(['fedizen-messages', uid], { messages: ['unrelated'] });
    qc.setQueryData(['content-filters', uid], { filters: ['retain'] });
    qc.setQueryData(['fedizen-cache-owner', uid], { handle: 'same@fedizen.net', generation: grant });

    for (const [feed, key] of Object.entries(keys) as Array<[keyof typeof keys, readonly string[]]>) {
      await discardUnverifiedFirstPage(qc, uid, feed);
      expect(qc.getQueryData(key)).toBeUndefined();
    }
    for (const key of derived) expect(qc.getQueryData(key)).toBeUndefined();
    expect(qc.getQueryData(['fedizen-circle-feed', uid, 'unrelated'])).toEqual({ posts: [{ id: 'keep-other-feed' }] });
    expect(qc.getQueryData(['bonfire-native-home', other])).toEqual({ posts: [{ id: 'other-owner-native' }] });
    expect(qc.getQueryData(['fedizen-home', other])).toEqual({ posts: [{ id: 'other-owner' }] });
    expect(qc.getQueryData(['fedizen-messages', uid])).toEqual({ messages: ['unrelated'] });
    expect(qc.getQueryData(['content-filters', uid])).toEqual({ filters: ['retain'] });
    expect(qc.getQueryData(['fedizen-cache-owner', uid])).toEqual({
      handle: 'same@fedizen.net', generation: grant,
    });
    qc.clear();
  });

  test('an in-flight response started before the new reader cannot repopulate a discarded query', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let resolve!: (data: { posts: { id: string }[] }) => void;
    const old = new Promise<{ posts: { id: string }[] }>(r => { resolve = r; });
    const pending = qc.fetchQuery({ queryKey: ['fedizen-local', uid], queryFn: () => old }).catch(() => null);
    await discardUnverifiedFirstPage(qc, uid, 'local');
    resolve({ posts: [{ id: 'blocked-before-visit' }] });
    await pending;
    expect(qc.getQueryData(['fedizen-local', uid])).toBeUndefined();
    qc.clear();
  });

  test('disk snapshot is an unrendered Local candidate only, never a Home/For You fallback', () => {
    const hook = text('src/components/social/useDeviceFeedCache.ts');
    expect(hook).toContain('discardUnverifiedFirstPage(qc, uid, feed)');
    expect(hook).toContain("feed === 'local' && !!status.conditionalLocalEnabled");
    expect(hook).toContain('candidate: snapshot');
    expect(hook).not.toContain('qc.setQueryData(key, data');
    expect(hook).not.toContain('qc.setQueryData(key, snapshot');
    const local = text('src/components/social/useFeeds.ts');
    expect(local).toContain('const saved = device.candidate?.data');
    expect(local).toContain('const fence = await readDeviceCacheFence(id)');
    expect(local).toContain('fence !== device.fenceVersion');
    expect(local).toContain('current !== previousVisible');
    expect(local).not.toContain("const saved = qc.getQueryData<");
  });

  test('server-confirmed first-page cache write witnesses survive TanStack structural sharing', () => {
    const home = text('src/components/social/useFedizen.ts');
    const feeds = text('src/components/social/useFeeds.ts');
    expect(home).toContain('structuralSharing: false');
    expect((feeds.match(/structuralSharing: false/g) ?? []).length).toBe(2);
    expect(home).toContain('loading: !!id && !q.isError');
    expect(feeds).toContain('isLoading: !!id && enabled && !q.isError');
    expect(feeds).toContain('isLoading: !!id && !q.isError');
  });

  test('Local pages must always use a provider-fresh read before a conditional cache decision', () => {
    const server = text('src/lib/fedizen.functions.ts');
    const local = server.slice(server.indexOf('export const getFedizenLocal = '),
      server.indexOf('export const getCircleFeed = '));
    expect(local).toContain("timelinePage(c.token, '/api/v1/timelines/local?limit=20', data.max, true)");
    expect(server).toContain('freshProvider ? { freshProvider: true } : {}');
    const fetch = text('src/lib/fedizen.server.ts');
    expect(fetch).toContain("const requiresProviderRead = isStatus || !!opts.freshProvider");
    expect(fetch).toContain('requiresProviderRead ? 0 : reuseFor(path)');
    expect(fetch).toContain("'provider-fresh '");
    expect(local).toContain('deviceCacheConnection(context.userId)');
    expect(local.indexOf('timelinePage(')).toBeLessThan(local.indexOf('mayReuseFreshLocal({'));
  });

  test('two independent grant witnesses and a full public-only page remain mandatory', async () => {
    const page = { posts: [{ id: 'p1', visibility: 'public', paragraphs: ['Hello'] }] };
    const digest = await localPageDigest(page);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(await mayReuseFreshLocal({
      page, claimedDigest: digest!, claimedGeneration: grant,
      generationBefore: grant, generationAfter: grant,
      grantBoundBefore: true, grantBoundAfter: true, fullProviderAnswer: true,
    })).toBe(true);
    expect(await mayReuseFreshLocal({
      page: { posts: [{ ...page.posts[0], visibility: 'private' }] },
      claimedDigest: digest!, claimedGeneration: grant,
      generationBefore: grant, generationAfter: grant,
      grantBoundBefore: true, grantBoundAfter: true, fullProviderAnswer: true,
    })).toBe(false);
    expect(await mayReuseFreshLocal({
      page, claimedDigest: digest!, claimedGeneration: grant,
      generationBefore: grant, generationAfter: grant,
      grantBoundBefore: true, grantBoundAfter: true, fullProviderAnswer: false,
    })).toBe(false);
  });

  test('no stale Home fallback on provider error, no infinite first-page validity', () => {
    const server = text('src/lib/fedizen.functions.ts');
    const home = server.slice(server.indexOf('export const getFedizenHome = '),
      server.indexOf('export const getGroupedNotifications = '));
    expect(home).not.toContain('keptHome');
    expect(home).not.toContain('keepHome');
    expect(home).toContain('error,');
    const hook = text('src/components/social/useFedizen.ts');
    expect(hook).not.toContain('savedHome(');
    expect(hook).toContain('staleTime: 30_000');
    expect(hook).toContain('refetchOnWindowFocus: false');
    expect(hook).toContain('id, device.grantGeneration, device.fenceVersion, id ? deviceCacheEpoch(id) : null');
    expect(hook).toContain('const readDetails = scopedNativeDetails(detailState, detailScope)');
    expect(hook).toContain("['bonfire-native-details', id, detailScope, toRead.join(',')]");
    expect(hook).toContain('if (!result || result.scope !== detailScope');
    expect(hook).toContain('if (activeDetailScope.current !== detailScope)');
    expect(hook).toContain("if (r.status === 'disconnected' || r.status === 'authorization-unverified')");
    expect(hook).toContain('reconcileNativeContinuationStatus(previous, r.status)');
    expect(hook).not.toContain('setReadDetails({})');
  });
  test('Circle/Local pagination grant refusal evicts the correct owner, including older cached bodies', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ownKeys = [
      ['fedizen-circle-feed', uid, 'circle'],
      ['fedizen-circle-feed', uid, 'circle', 'older', 'cursor'],
      ['fedizen-local', uid],
      ['fedizen-local', uid, 'older', 'cursor'],
      ['bonfire-native-home', uid],
      ['fedizen-saved', uid],
      ['fedizen-messages', uid],
      ['fedizen-notification-groups', uid, 'all'],
      ['fedizen-notification-groups', uid, 'all', 'older', 'cursor'],
      ['fedizen-follow-requests', uid],
    ];
    for (const key of ownKeys) qc.setQueryData(key, { posts: [{ id: 'withdrawn-body' }] });
    qc.setQueryData(['fedizen-local', other], { posts: [{ id: 'other-body' }] });
    qc.setQueryData(['fedizen-circle-feed', other, 'circle'], { posts: [{ id: 'other-circle' }] });
    qc.setQueryData(['fedizen-messages', other], { conversations: [{ id: 'other-private' }] });
    qc.setQueryData(['fedizen-notification-groups', other, 'all'], { pages: [{ groups: [{ id: 'other-group' }] }] });
    qc.setQueryData(['content-filters', uid], { allowed: ['keep-settings'] });
    const result = await evictRefusedOwnerRead(qc, uid, deviceCacheEpoch(uid), 'fedizen-circle-feed:circle',
      { posts: [], error: 'authorization-unverified' as const });
    expect(result.posts).toEqual([]);
    for (const key of ownKeys) expect(qc.getQueryData(key)).toBeUndefined();
    expect(qc.getQueryData(['fedizen-local', other])).toEqual({ posts: [{ id: 'other-body' }] });
    expect(qc.getQueryData(['fedizen-circle-feed', other, 'circle'])).toEqual({ posts: [{ id: 'other-circle' }] });
    expect(qc.getQueryData(['fedizen-messages', other])).toEqual({ conversations: [{ id: 'other-private' }] });
    expect(qc.getQueryData(['fedizen-notification-groups', other, 'all'])).toEqual({ pages: [{ groups: [{ id: 'other-group' }] }] });
    expect(qc.getQueryData(['content-filters', uid])).toEqual({ allowed: ['keep-settings'] });
    qc.clear();
  });

  test('only genuine owner authorization denials evict; transient 429/503 and resource-not-found do not', async () => {
    const qc = new QueryClient();
    const key = ['fedizen-circle-feed', uid, 'circle'];
    const reasons = ['authorization-unverified', 'expired', 'needs-permission', 'not-connected'];
    for (const reason of reasons) expect(ownerFeedAuthorizationRefused(reason)).toBe(true);
    for (const reason of ['unavailable', 'rate-limited', 'not-found', null, undefined])
      expect(ownerFeedAuthorizationRefused(reason)).toBe(false);
    for (const error of ['unavailable', 'rate-limited', 'not-found']) {
      qc.setQueryData(key, { posts: [{ id: 'retain-on-network-outage' }] });
      const epoch = deviceCacheEpoch(uid);
      await evictRefusedOwnerRead(qc, uid, epoch, 'fedizen-circle-feed:circle', { posts: [], error });
      expect(qc.getQueryData(key)).toEqual({ posts: [{ id: 'retain-on-network-outage' }] });
      expect(deviceCacheEpoch(uid)).toBe(epoch);
    }
    qc.clear();
  });

  test('a late denied page from the previous local epoch cannot erase a reconnected owner', async () => {
    const qc = new QueryClient();
    const key = ['fedizen-local', uid];
    const staleEpoch = deviceCacheEpoch(uid);
    await clearDeviceFeedCache(uid); // simulate a newer owner grant/session fence
    qc.setQueryData(key, { posts: [{ id: 'fresh-current-owner' }] });
    await expect(evictRefusedOwnerRead(qc, uid, staleEpoch, 'fedizen-local:older',
      { posts: [], error: 'authorization-unverified' })).rejects.toThrow('superseded');
    expect(qc.getQueryData(key)).toEqual({ posts: [{ id: 'fresh-current-owner' }] });
    qc.clear();
  });

  test('Circle and Local older readers check request epoch and evict refusals before accepting an older page', () => {
    const source = text('src/components/social/useFeeds.ts');
    const circle = source.slice(source.indexOf('export function useCircleFeedOlder'),
      source.indexOf('export function useLocalFeed'));
    const local = source.slice(source.indexOf('export function useLocalFeed'));
    for (const body of [circle, local]) {
      expect(body).toContain('const epoch = deviceCacheEpoch(owner)');
      expect(body).toContain('evictRefusedOwnerRead(qc, owner, epoch,');
    }
    const older = text('src/components/social/useOlderPages.ts');
    expect(older).toContain('const posts = useMemo(() => enabled');
    expect(older).toContain('hasMore: enabled && start != null');
    expect(older).toContain('if (page.error) throw');
  });

});
