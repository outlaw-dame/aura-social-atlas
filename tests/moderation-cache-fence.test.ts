import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  cachedModeration, forgetModeration, _resetModerationCache, MODERATION_MS, isCurrentModeration,
} from '../src/lib/moderation-cache.server';
import type { SpotlightModeration } from '../src/lib/spotlight-curation';

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
};
const policy = (blockedHandles: string[]): SpotlightModeration => ({
  blockedHandles, mutedHandles: [], blockedIds: [], mutedIds: [],
  domainCoverage: 'unavailable', blockedDomains: [],
});
beforeEach(_resetModerationCache);

describe('fail-closed moderation cache invalidation', () => {
  test('a block/mute invalidates an already-in-flight snapshot for its existing caller', async () => {
    const old = createDeferred<SpotlightModeration | null>();
    let reads = 0;
    const pending = cachedModeration('user-a|token-1', () => { reads++; return old.promise; }, 1_000);
    await Promise.resolve();
    expect(reads).toBe(1);

    forgetModeration('user-a');
    const fresh = policy(['@blocked@sample.example']);
    const replacement = cachedModeration('user-a|token-1', async () => { reads++; return fresh; }, 1_001);
    old.resolve(policy([]));
    expect(await pending).toBeNull();
    expect(await replacement).toEqual(fresh);
    expect(await cachedModeration('user-a|token-1', async () => {
      throw new Error('should reuse fresh cached result');
    }, 1_002)).toEqual(fresh);
    expect(reads).toBe(2);
  });

  test('an expired slow read never overwrites a newer completed strict snapshot', async () => {
    const first = createDeferred<SpotlightModeration | null>();
    const older = cachedModeration('user-a|token-1', () => first.promise, 0);
    const current = policy(['@muted@sample.example']);
    const newer = cachedModeration('user-a|token-1', async () => current, MODERATION_MS + 1);
    first.resolve(policy([]));
    expect(await older).toBeNull();
    expect(await newer).toEqual(current);
    expect(await cachedModeration('user-a|token-1', async () => null,
      MODERATION_MS + 2)).toEqual(current);
  });

  test('invalidating one user never discards another owner or new Fedizen connection', async () => {
    const a = createDeferred<SpotlightModeration | null>();
    const b = createDeferred<SpotlightModeration | null>();
    const pendingA = cachedModeration('owner-a|connection-old', () => a.promise, 0);
    const pendingB = cachedModeration('owner-b|connection-b', () => b.promise, 0);
    forgetModeration('owner-a');
    const pendingNew = cachedModeration('owner-a|connection-new', async () =>
      policy(['@new@sample.example']), 1);
    a.resolve(policy([]));
    b.resolve(policy(['@other@sample.example']));
    expect(await pendingA).toBeNull();
    expect(await pendingB).toEqual(policy(['@other@sample.example']));
    expect(await pendingNew).toEqual(policy(['@new@sample.example']));
  });

  test('concurrent callers deduplicate only the live strict moderation read', async () => {
    const deferred = createDeferred<SpotlightModeration | null>();
    let reads = 0;
    const fn = () => { reads++; return deferred.promise; };
    const x = cachedModeration('owner-a|connection', fn, 0);
    const y = cachedModeration('owner-a|connection', fn, 1);
    await Promise.resolve();
    expect(reads).toBe(1);
    deferred.resolve(policy([]));
    expect(await Promise.all([x, y])).toEqual([policy([]), policy([])]);
    expect(reads).toBe(1);
  });

  test('a cancellation before the read starts never dispatches stale moderation work', async () => {
    let dispatched = 0;
    const pending = cachedModeration('owner-a|old', async () => {
      dispatched++; return policy([]);
    }, 1);
    forgetModeration('owner-a');
    expect(await pending).toBeNull();
    expect(dispatched).toBe(0);
    expect(await cachedModeration('owner-a|new', async () => {
      dispatched++; return policy(['@blocked@sample.example']);
    }, 2)).toEqual(policy(['@blocked@sample.example']));
    expect(dispatched).toBe(1);
  });

  test('an already-resolved snapshot loses authority before asynchronous response assembly completes', async () => {
    const scope = 'owner-a|token-1';
    const snapshot = await cachedModeration(scope, async () => policy([]), 1);
    expect(isCurrentModeration(scope, snapshot)).toBe(true);
    // Models a block while Spotlight resolves podcast creators or origin replies
    // await account relationships after the full moderation list has returned.
    forgetModeration('owner-a');
    expect(isCurrentModeration(scope, snapshot)).toBe(false);
    expect(isCurrentModeration(scope, null)).toBe(false);
    const fresh = await cachedModeration(scope, async () => policy(['@new@sample.example']), 2);
    expect(isCurrentModeration(scope, fresh)).toBe(true);
    expect(isCurrentModeration(scope, snapshot)).toBe(false);
  });

  test('personalized Spotlight and external replies fence on the latest snapshot at response time', () => {
    const spotlight = readFileSync('src/lib/spotlight.functions.ts', 'utf8');
    const replies = readFileSync('src/lib/origin-replies.functions.ts', 'utf8');
    // Both paths have asynchronous enrichment after the initial strict read.
    const viewer = spotlight.slice(spotlight.indexOf('export const getViewerSpotlight'));
    expect(viewer.match(/snapshot\.isCurrent\(\)/g)?.length).toBe(3);
    expect(viewer).toContain('readDiscoveryOwnerPolicy(context.userId, connected)');
    expect(readFileSync('src/lib/discovery-owner-policy.server.ts', 'utf8')).toContain('isCurrentModeration(scope, rest)');
    expect(replies.match(/mc\.isCurrentModeration\(uid, rest\)/g)?.length).toBe(3);
    expect(replies).toContain('if (!l.fromCache)');
    expect(replies).not.toContain('mc.keepAuthor(uid, acct, found)');
  });

  test('rejected or synchronously throwing upstream reads return null and are retriable', async () => {
    const initial = cachedModeration('owner-a|connection', () => {
      throw new Error('mock Fedizen rejected');
    }, 0);
    expect(await initial).toBeNull();
    expect(await cachedModeration('owner-a|connection', async () => policy([]), 1))
      .toEqual(policy([]));
  });
});
