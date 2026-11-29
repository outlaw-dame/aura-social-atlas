import { beforeEach, describe, expect, test } from 'bun:test';
import {
  cachedModeration, forgetModeration, _resetModerationCache, MODERATION_MS,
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

  test('rejected or synchronously throwing upstream reads return null and are retriable', async () => {
    const initial = cachedModeration('owner-a|connection', () => {
      throw new Error('mock Fedizen rejected');
    }, 0);
    expect(await initial).toBeNull();
    expect(await cachedModeration('owner-a|connection', async () => policy([]), 1))
      .toEqual(policy([]));
  });
});
