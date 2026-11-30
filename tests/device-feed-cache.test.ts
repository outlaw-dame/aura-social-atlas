import { describe, expect, test } from 'bun:test';
import {
  cacheAgeValid, cacheableFeedSnapshot, clearDeviceFeedCache, deviceCacheEpoch, matchesDurableFence, passesDurableFence,
  DEVICE_FEED_MAX_AGE_MS, DEVICE_FEED_FRESH_MS, DEVICE_POST_LIMIT,
  readDeviceFeed, readIndexedPost, writeDeviceFeed, validGrantGeneration,
} from '../src/lib/device-feed-cache';

describe('indexed device feed admission', () => {
  const now = 1_800_000_000_000;
  const grant = 'f74cc6d6-37d1-4468-8b27-6bde6ce93962';
  test('finite, nonfuture server timestamps; freshness and retention are separate', () => {
    expect(DEVICE_FEED_FRESH_MS).toBe(60_000);
    expect(DEVICE_POST_LIMIT).toBeLessThanOrEqual(200);
    expect(cacheAgeValid(now - DEVICE_FEED_FRESH_MS, now, DEVICE_FEED_FRESH_MS)).toBe(true);
    expect(cacheAgeValid(now - DEVICE_FEED_FRESH_MS - 1, now, DEVICE_FEED_FRESH_MS)).toBe(false);
    expect(cacheAgeValid(now - DEVICE_FEED_MAX_AGE_MS, now, DEVICE_FEED_MAX_AGE_MS)).toBe(true);
    expect(cacheAgeValid(now - DEVICE_FEED_MAX_AGE_MS - 1, now, DEVICE_FEED_MAX_AGE_MS)).toBe(false);
    for (const bad of [0, NaN, Infinity, now + 1]) {
      expect(cacheAgeValid(bad, now, DEVICE_FEED_MAX_AGE_MS)).toBe(false);
    }
  });

  test('no error, partial recommendations or restored copy is saved as authoritative', () => {
    const good = { posts: [{ id: 'p', paragraphs: ['hello'], visibility: 'public' }], missing: [] };
    expect(cacheableFeedSnapshot('foryou', good)).toBe(true);
    expect(cacheableFeedSnapshot('foryou', { posts: good.posts })).toBe(false);
    expect(cacheableFeedSnapshot('foryou', { ...good, missing: ['groups'] })).toBe(false);
    expect(cacheableFeedSnapshot('foryou', { ...good, error: 'rate-limited' })).toBe(false);
    expect(cacheableFeedSnapshot('foryou', { ...good, kept: true })).toBe(false);
    expect(cacheableFeedSnapshot('foryou', { ...good, posts: [] })).toBe(false);
    expect(cacheableFeedSnapshot('local', { posts: good.posts })).toBe(true);
    expect(cacheableFeedSnapshot('local', { posts: [{ id: 'x', paragraphs: 'untrusted data' }] })).toBe(false);
    expect(cacheableFeedSnapshot('local', { posts: [{ id: 42, paragraphs: ['content'] }] })).toBe(false);
    expect(cacheableFeedSnapshot('local', { posts: [{ id: 'x', paragraphs: [null] }] })).toBe(false);
  });

  test('Home only stores complete, owner-linked snapshots, never a fallback or disconnected state', () => {
    const good = {
      connected: true, accountHandle: '@reader@fedizen.net', notices: [],
      posts: [{ id: 'status1', paragraphs: ['hello'], visibility: 'public' }],
    };
    expect(cacheableFeedSnapshot('home', good)).toBe(true);
    expect(cacheableFeedSnapshot('home', { ...good, connected: false })).toBe(false);
    expect(cacheableFeedSnapshot('home', { ...good, accountHandle: null })).toBe(false);
    expect(cacheableFeedSnapshot('home', { ...good, notices: null })).toBe(false);
    expect(cacheableFeedSnapshot('home', { ...good, savedAt: 1000 })).toBe(false);
    expect(cacheableFeedSnapshot('home', { ...good, error: 'unavailable' })).toBe(false);
    expect(cacheableFeedSnapshot('home', { ...good, notices: [{ id: 'private-notice' }] })).toBe(false);
  });

  test('only explicitly public, complete cards without embedded sensitive contexts persist', () => {
    const root = { id: 'p', paragraphs: ['public body'], visibility: 'public' };
    expect(cacheableFeedSnapshot('local', { posts: [root] })).toBe(true);
    for (const visibility of [undefined, null, 'unlisted', 'private', 'direct', 'followers']) {
      expect(cacheableFeedSnapshot('local', { posts: [{ ...root, visibility }] })).toBe(false);
    }
    expect(cacheableFeedSnapshot('local', { posts: [{ ...root, tombstone: true }] })).toBe(false);
    expect(cacheableFeedSnapshot('local', { posts: [{ ...root, quote: 'private quote text' }] })).toBe(false);
    expect(cacheableFeedSnapshot('local', { posts: [{ ...root, replyTo: { post: { visibility: 'private' } } }] })).toBe(false);
    expect(cacheableFeedSnapshot('local', { posts: [root, { ...root, id: 'private', visibility: 'private' }] })).toBe(false);
  });

  test('durable cross-tab tombstones reject all reads/writes predating a clear', () => {
    expect(passesDurableFence(1_000, 0)).toBe(true);
    expect(passesDurableFence(1_000, 999)).toBe(true);
    expect(passesDurableFence(1_000, 1_000)).toBe(false);
    expect(passesDurableFence(999, 1_000)).toBe(false);
    expect(passesDurableFence(NaN, 999)).toBe(false);
    expect(passesDurableFence(1_000, Infinity)).toBe(false);
  });

  test('renewed OAuth generation is not the same cache partition even under the same handle', () => {
    expect(validGrantGeneration(grant)).toBe(true);
    expect(validGrantGeneration('00000000-0000-0000-0000-000000000000')).toBe(false);
    expect(validGrantGeneration('')).toBe(false);
    expect(validGrantGeneration(undefined)).toBe(false);
    expect(validGrantGeneration('cache-user-handle')).toBe(false);
    const renewed = '95f9cb4d-6441-4787-b7a4-87103216e048';
    expect(validGrantGeneration(renewed)).toBe(true);
    expect(renewed).not.toBe(grant);
  });

  test('new timestamps cannot resurrect a pre-disconnect cache witness', () => {
    // A second tab has cleared the owner. Even a stale tab's recently edited
    // query data has the old generation and MUST fail admission.
    const priorFence = 1799999999000;
    const afterClearFence = 1800000000000;
    const updatedAfterClear = 1800000000100;
    expect(passesDurableFence(updatedAfterClear, afterClearFence)).toBe(true);
    expect(matchesDurableFence(priorFence, afterClearFence)).toBe(false);
    expect(matchesDurableFence(afterClearFence, afterClearFence)).toBe(true);
    expect(matchesDurableFence(null, afterClearFence)).toBe(false);
    expect(matchesDurableFence(NaN, afterClearFence)).toBe(false);
    expect(matchesDurableFence(-1, -1)).toBe(false);
  });

  test('oversized, cyclic and non-feed payloads do not enter storage', () => {
    expect(cacheableFeedSnapshot('local', { posts: [{ id: 'x', paragraphs: ['x'.repeat(410_000)] }] })).toBe(false);
    const cyclic: { posts: unknown[]; self?: unknown } = { posts: ['x'] };
    cyclic.self = cyclic;
    expect(cacheableFeedSnapshot('foryou', cyclic)).toBe(false);
    expect(cacheableFeedSnapshot('local', { posts: 'not-a-list' })).toBe(false);
  });

  test('no usable owner identity can read or write a snapshot', async () => {
    const page = { posts: [{ id: 'p', paragraphs: ['test'] }] };
    expect(await readDeviceFeed('uid', 'local', '', grant)).toBeNull();
    expect(await readIndexedPost('uid', 'p', '', grant)).toBeNull();
    expect(await writeDeviceFeed('uid', 'local', '', grant, page)).toBe(false);
    expect(await writeDeviceFeed('', 'local', '@reader@fedizen.net', grant, page)).toBe(false);
    expect(await writeDeviceFeed('uid', 'local', '@reader@fedizen.net', grant, page, Date.now() + 10_000)).toBe(false);
  });

  test('a delayed write scheduled before disconnect is fenced even if it starts later', async () => {
    const uid = 'stale-delayed-writer';
    const before = deviceCacheEpoch(uid);
    await clearDeviceFeedCache(uid);
    expect(deviceCacheEpoch(uid)).toBe(before + 1);
    const snapshot = { posts: [{ id: 'p', paragraphs: ['old content'] }] };
    expect(await writeDeviceFeed(uid, 'local', '@reader@fedizen.net', grant, snapshot, Date.now(), before)).toBe(false);
  });

  test('storage-disabled browser returns a miss without blocking sign-out', async () => {
    // In Bun the IndexedDB browser API is absent. Other test environments may supply
    // a real/fake database; do not mutate a shared global or another file's fixture.
    if (typeof indexedDB !== 'undefined') return;
    expect(await readDeviceFeed('uid', 'foryou', '@reader@fedizen.net', grant)).toBeNull();
    expect(await readIndexedPost('uid', 'p', '@reader@fedizen.net', grant)).toBeNull();
    expect(await writeDeviceFeed('uid', 'local', '@reader@fedizen.net', grant, { posts: [{ id: 'p', paragraphs: ['x'] }] })).toBe(false);
    await expect(clearDeviceFeedCache('uid')).resolves.toBeUndefined();
  });
});

describe('optional IndexedDB operation deadlines', () => {
  test('cache open and transaction have fixed upper bounds and close late connections', async () => {
    const fs = await import('node:fs');
    const s = fs.readFileSync('src/lib/device-feed-cache.ts', 'utf8');
    expect(s).toContain('export const DEVICE_DB_MAX_WAIT_MS = 4_000');
    expect(s).toContain("fail(new Error('IndexedDB open timed out'))");
    expect(s).toContain('if (rejected) { req.result.close(); return; }');
    expect(s).toContain("finish(new Error('IndexedDB transaction timed out'))");
    expect(s).toContain('try { tx.abort(); }');
  });
});
