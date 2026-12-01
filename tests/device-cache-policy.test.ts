import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { isOwnerDeviceFeedQuery, revokeOwnerDeviceFeeds } from '../src/lib/device-cache-policy';
import { deviceCacheEpoch } from '../src/lib/device-feed-cache';

describe('moderation and post-mutation disk cache invalidation', () => {
  const ownerA = '123e4567-e89b-42d3-a456-426614174000';
  const ownerB = '123e4567-e89b-42d3-a456-426614174001';

  test('strictly selects only feeds belonging to the acting owner', () => {
    expect(isOwnerDeviceFeedQuery(['fedizen-home', ownerA], ownerA)).toBe(true);
    expect(isOwnerDeviceFeedQuery(['fedizen-local', ownerA, 'older'], ownerA)).toBe(true);
    expect(isOwnerDeviceFeedQuery(['fedizen-foryou', ownerB], ownerA)).toBe(false);
    expect(isOwnerDeviceFeedQuery(['fedizen-circle-feed', ownerA, 'abc'], ownerA)).toBe(true);
    expect(isOwnerDeviceFeedQuery(['fedizen-messages', ownerA], ownerA)).toBe(true);
    expect(isOwnerDeviceFeedQuery(['fedizen-notification-groups', ownerA, 'all'], ownerA)).toBe(true);
    expect(isOwnerDeviceFeedQuery(['fedizen-follow-requests', ownerA], ownerA)).toBe(true);
    expect(isOwnerDeviceFeedQuery(['fedizen-messages', ownerB], ownerA)).toBe(false);
    expect(isOwnerDeviceFeedQuery(['fedizen-status', ownerA], ownerA)).toBe(false);
    expect(isOwnerDeviceFeedQuery(['fedizen-home', ownerA + '-other'], ownerA)).toBe(false);
    expect(isOwnerDeviceFeedQuery(['fedizen-home'], ownerA)).toBe(false);
    expect(isOwnerDeviceFeedQuery(['fedizen-home', ownerB], ownerB)).toBe(true);
    expect(isOwnerDeviceFeedQuery(['fedizen-thread', ownerA, 'status', 'reader', 1], ownerA)).toBe(true);
    expect(isOwnerDeviceFeedQuery(['origin-replies', ownerA, 1, 'reader', 'example.org'], ownerA)).toBe(true);
    expect(isOwnerDeviceFeedQuery(['fedizen-thread', ownerB, 'status', 'reader', 1], ownerA)).toBe(false);
  });

  test('a mutation immediately fences pending writes, drops only its owner feeds and retains settings/other owner', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const before = deviceCacheEpoch(ownerA);
    qc.setQueryData(['fedizen-home', ownerA], { posts: [{ id: 'obsolete' }] });
    qc.setQueryData(['fedizen-home', ownerA, 'older', 'cursor'], { pages: [{ posts: [] }] });
    qc.setQueryData(['fedizen-foryou', ownerA], { posts: [{ id: 'obsolete' }] });
    qc.setQueryData(['fedizen-thread', ownerA, 'status', 'reader', 1],
      { post: { paragraphs: ['old thread body'] } });
    qc.setQueryData(['origin-replies', ownerA, 1, 'reader', 'example.org', 'status'],
      { replies: [{ paragraphs: ['old origin reply'] }] });
    qc.setQueryData(['fedizen-thread', ownerB, 'status', 'reader', 1],
      { post: { paragraphs: ['another owner'] } });
    qc.setQueryData(['fedizen-messages', ownerA], { conversations: [{ id: 'old-private' }] });
    qc.setQueryData(['fedizen-notification-groups', ownerA, 'all'], { pages: [{ groups: [{ id: 'old-private' }] }] });
    qc.setQueryData(['fedizen-follow-requests', ownerA], { people: [{ id: 'old-private' }] });
    qc.setQueryData(['fedizen-messages', ownerB], { conversations: [{ id: 'other-owner' }] });
    qc.setQueryData(['fedizen-home', ownerB], { posts: [{ id: 'other-owner' }] });
    qc.setQueryData(['content-filters', ownerA], { filters: [] });
    await revokeOwnerDeviceFeeds(qc, ownerA);
    expect(deviceCacheEpoch(ownerA)).toBe(before + 1);
    expect(qc.getQueryData(['fedizen-home', ownerA])).toBeUndefined();
    expect(qc.getQueryData(['fedizen-home', ownerA, 'older', 'cursor'])).toBeUndefined();
    expect(qc.getQueryData(['fedizen-foryou', ownerA])).toBeUndefined();
    expect(qc.getQueryData(['fedizen-thread', ownerA, 'status', 'reader', 1])).toBeUndefined();
    expect(qc.getQueryData(['origin-replies', ownerA, 1, 'reader', 'example.org', 'status']))
      .toBeUndefined();
    expect(qc.getQueryData(['fedizen-thread', ownerB, 'status', 'reader', 1]))
      .toEqual({ post: { paragraphs: ['another owner'] } });
    expect(qc.getQueryData(['fedizen-messages', ownerA])).toBeUndefined();
    expect(qc.getQueryData(['fedizen-notification-groups', ownerA, 'all'])).toBeUndefined();
    expect(qc.getQueryData(['fedizen-follow-requests', ownerA])).toBeUndefined();
    expect(qc.getQueryData(['fedizen-messages', ownerB])).toEqual({ conversations: [{ id: 'other-owner' }] });
    expect(qc.getQueryData(['fedizen-home', ownerB])).toEqual({ posts: [{ id: 'other-owner' }] });
    expect(qc.getQueryData(['content-filters', ownerA])).toBeDefined();
    qc.clear();
  });

  test('mounted Saved query immediately loses prior content and remains refetchable', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ['fedizen-saved', ownerA] as const;
    const old = { posts: [{ id: 'blocked-before-mutation' }] };
    const fresh = { posts: [{ id: 'authorized-after-mutation' }] };
    qc.setQueryData(key, old);
    let releases: ((value: typeof fresh) => void)[] = [];
    const observer = new QueryObserver(qc, {
      queryKey: key,
      queryFn: () => new Promise<typeof fresh>(resolve => { releases.push(resolve); }),
      retry: false,
    });
    let emitted = observer.getCurrentResult();
    const unsub = observer.subscribe(result => { emitted = result; });
    try {
      await revokeOwnerDeviceFeeds(qc, ownerA);
      expect(qc.getQueryData(key)).toBeUndefined();
      expect(emitted.data).toBeUndefined();
      expect(qc.getQueryCache().find({ queryKey: key })).toBeDefined();
      // Resetting an active query must keep a live provider reader, not a
      // permanently detached observer after removeQueries.
      expect(releases.length).toBeGreaterThan(0);
      releases.forEach(release => release(fresh));
      await Promise.resolve();
      expect(qc.getQueryCache().find({ queryKey: key })).toBeDefined();
    } finally {
      releases.forEach(release => release(fresh));
      unsub();
      qc.clear();
    }
  });

  test('all successful moderation, edit and delete paths revoke disk snapshots', () => {
    for (const [path, count] of [
      ['src/components/social/useOwnPosts.ts', 3],
      ['src/components/social/useFedizenLibrary.ts', 1],
      ['src/components/social/useBlockedServers.ts', 1],
      ['src/components/social/useServerBlock.ts', 1],
      ['src/components/social/useIntelligence.tsx', 1],
    ] as const) {
      const source = readFileSync(path, 'utf8');
      expect(source).toContain('revokeOwnerDeviceFeeds');
      expect((source.match(/revokeOwnerDeviceFeeds\(/g) ?? []).length).toBeGreaterThanOrEqual(count);
    }
  });
});
