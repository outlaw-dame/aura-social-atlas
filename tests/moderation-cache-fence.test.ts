import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  cachedModeration, forgetModeration, _resetModerationCache, MODERATION_MS, MODERATION_RETRY_MIN_MS, MODERATION_RETRY_MAX_MS, isCurrentModeration, moderationCoolingDown,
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
    expect(isCurrentModeration(scope, snapshot, 2)).toBe(true);
    // Models a block while Spotlight resolves podcast creators or origin replies
    // await account relationships after the full moderation list has returned.
    forgetModeration('owner-a');
    expect(isCurrentModeration(scope, snapshot, 2)).toBe(false);
    expect(isCurrentModeration(scope, null)).toBe(false);
    const fresh = await cachedModeration(scope, async () => policy(['@new@sample.example']), 2);
    expect(isCurrentModeration(scope, fresh, 2)).toBe(true);
    expect(isCurrentModeration(scope, snapshot, 2)).toBe(false);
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

  test('failed reads back off without exposing a previous policy or scheduling work', async () => {
    const scope='owner-a|connection';let now=1000,reads=0;
    const clock=()=>now,fail=async()=>{reads++;throw Error('provider unavailable');};
    const snap=await cachedModeration(scope,async()=>policy([]),clock);
    now+=MODERATION_MS;
    expect(isCurrentModeration(scope,snap,now)).toBe(false);
    expect(await cachedModeration(scope,fail,clock)).toBeNull();
    for(let i=0;i<20;i++)expect(await cachedModeration(scope,fail,clock)).toBeNull();
    expect(reads).toBe(1);
    expect(moderationCoolingDown(scope,now)).toBe(true);
    expect(moderationCoolingDown('other-owner|connection',now)).toBe(false);
    for(const delay of [MODERATION_RETRY_MIN_MS,10000,20000,MODERATION_RETRY_MAX_MS]){
      now+=delay-1;expect(await cachedModeration(scope,fail,clock)).toBeNull();
      const prior=reads;now++;expect(moderationCoolingDown(scope,now)).toBe(false);expect(await cachedModeration(scope,fail,clock)).toBeNull();expect(reads).toBe(prior+1);
    }
    forgetModeration('owner-a');
    expect(moderationCoolingDown(scope,now)).toBe(false);
    const fresh=await cachedModeration(scope,async()=>policy(['blocked']),clock);
    expect(isCurrentModeration(scope,fresh,now)).toBe(true);
    expect(isCurrentModeration(scope,snap,now)).toBe(false);
  });
  test('a failed slow read starts cooldown at settlement, not dispatch',async()=>{
    const scope='owner-a|connection';let now=1000,reads=0;
    const deferred=createDeferred<SpotlightModeration|null>();const clock=()=>now;
    const pending=cachedModeration(scope,()=>{reads++;return deferred.promise;},clock);
    await Promise.resolve();now+=12000;deferred.resolve(null);expect(await pending).toBeNull();
    expect(await cachedModeration(scope,async()=>{reads++;return policy([]);},clock)).toBeNull();expect(reads).toBe(1);
    now+=MODERATION_RETRY_MIN_MS;
    expect(await cachedModeration(scope,async()=>{reads++;return policy([]);},clock)).toEqual(policy([]));expect(reads).toBe(2);
  });
  test('a resolved policy cannot survive its deadline even without replacement',async()=>{
    const scope='owner-a|connection';let now=1000;const clock=()=>now;
    const snapshot=await cachedModeration(scope,async()=>policy([]),clock);
    expect(isCurrentModeration(scope,snapshot,now+MODERATION_MS-1)).toBe(true);
    expect(isCurrentModeration(scope,snapshot,now+MODERATION_MS)).toBe(false);
    const pending=createDeferred<SpotlightModeration|null>();now+=MODERATION_MS;
    const read=cachedModeration(scope,()=>pending.promise,clock);await Promise.resolve();now+=MODERATION_MS;pending.resolve(policy([]));expect(await read).toBeNull();
  });
});

test('cooldown cannot retain failures indefinitely across quiet time or clock rollback',async()=>{
  const scope='owner-a|connection';let now=1000,calls=0;const clock=()=>now,fail=async()=>{calls++;return null;};
  await cachedModeration(scope,fail,clock);now+=5000;await cachedModeration(scope,fail,clock);
  expect(moderationCoolingDown(scope,now+5000)).toBe(true);
  now+=MODERATION_MS+30000;await cachedModeration(scope,fail,clock);
  expect(moderationCoolingDown(scope,now+5000)).toBe(false);
  now-=1000;await cachedModeration(scope,fail,clock);expect(calls).toBe(4);
});
