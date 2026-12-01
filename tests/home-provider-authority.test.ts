import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { homeDenialRequiresRevocation, homeHeadHasMissingEntries, refreshedHomeHead } from '../src/lib/home-provider-authority';

const posts = (...ids: string[]) => ids.map(id => ({ id, paragraphs: [id], editedAt: null as string | null }));
const code = (p: string) => readFileSync(p, 'utf8');

describe('provider-authoritative Home first-page reconciliation', () => {
  test('an identical provider head does not revoke a feed', () => {
    expect(homeHeadHasMissingEntries(posts('a', 'b', 'c'), posts('a', 'b', 'c'))).toBe(false);
  });

  test('new posts arriving ahead of a shared anchor do not cause avoidable cache invalidation', () => {
    expect(homeHeadHasMissingEntries(posts('c', 'b', 'a'), posts('e', 'd', 'c', 'b', 'a'))).toBe(false);
  });

  test('a block, mute or deletion of a post between current head anchors invalidates all stale pages', () => {
    expect(homeHeadHasMissingEntries(posts('c', 'blocked', 'b', 'a'), posts('d', 'c', 'b', 'a'))).toBe(true);
    expect(homeHeadHasMissingEntries(posts('c', 'muted', 'b', 'a'), posts('c', 'b', 'a'))).toBe(true);
  });

  test('disappearance of the previously newest post is detected even with many newer arrivals', () => {
    expect(homeHeadHasMissingEntries(posts('now-denied', 'shared', 'older'), posts('new', 'shared', 'older'))).toBe(true);
  });

  test('no overlap means the old snapshot is not authorized by the refreshed first page', () => {
    expect(homeHeadHasMissingEntries(posts('a', 'b', 'c'), posts('z', 'y', 'x'))).toBe(true);
    expect(homeHeadHasMissingEntries(posts('a', 'b'), [])).toBe(true);
  });

  test('no former posts visible is not a revocation signal', () => {
    expect(homeHeadHasMissingEntries([], posts('a', 'b'))).toBe(false);
    expect(homeHeadHasMissingEntries([], [])).toBe(false);
  });

  test('do not infer absence of deeper posts outside the provider-covered prefix', () => {
    // Once a shared anchor is reached, these deeper posts may simply have
    // moved beyond limit=20. Do not overclaim the current page as the entire
    // author's timeline, or destroy reading position needlessly.
    expect(homeHeadHasMissingEntries(posts('top', 'shared', 'older', 'deep'), posts('new', 'top', 'shared'))).toBe(false);
  });

  test('a previously waiting newest post is included in disappearance checks', () => {
    const waiting = posts('pending-blocked');
    const displayed = posts('same', 'older');
    expect(homeHeadHasMissingEntries([...waiting, ...displayed], posts('new', 'same', 'older'))).toBe(true);
  });

  test('normal edit and visibility changes update the existing card even with no new IDs', () => {
    const previous = posts('p1', 'p2');
    const now = [{ ...previous[0], paragraphs: ['edited'], editedAt: '2026-11-30T14:00:00Z' },
      { ...previous[1], paragraphs: ['changed visibility'] }];
    const result = refreshedHomeHead(previous, now);
    expect(result.map(p => p.paragraphs[0])).toEqual(['edited', 'changed visibility']);
    expect(result[0].editedAt).toBe('2026-11-30T14:00:00Z');
    expect(homeHeadHasMissingEntries(previous, now)).toBe(false);
  });

  test('refresh matching cards without inserting unseen new posts or changing scroll order', () => {
    const current = posts('c', 'b', 'a');
    const now = posts('new', 'c', 'a');
    const updated = refreshedHomeHead(current, now);
    expect(updated.map(p => p.id)).toEqual(['c', 'b', 'a']);
    expect(updated[1]).toBe(current[1]);
  });

  test('pure reconciliation does not mutate either source array', () => {
    const old = posts('a', 'b');
    const next = posts('new', 'a', 'b');
    const before = JSON.stringify(old);
    const latest = JSON.stringify(next);
    homeHeadHasMissingEntries(old, next);
    refreshedHomeHead(old, next);
    expect(JSON.stringify(old)).toBe(before);
    expect(JSON.stringify(next)).toBe(latest);
  });

  test('Home latest aborts old owner epochs and changed query versions', () => {
    const hook = code('src/components/social/useHomeTimeline.ts');
    expect(hook).toContain('const startedAtEpoch = deviceCacheEpoch(id)');
    expect(hook).toContain('const firstPageAtDispatch = qc.getQueryData');
    expect(hook).toContain('qc.getQueryData(key) !== firstPageAtDispatch');
    expect(hook).toContain('deviceCacheEpoch(id) !== startedAtEpoch');
  });

  test('definitive denial remains authoritative despite an unrelated cached query update', () => {
    for (const denial of ['expired', 'not-connected', 'needs-permission', 'authorization-unverified']) {
      // The query object is intentionally NOT an input: a cosmetic query
      // update in flight cannot override an authorization denial.
      expect(homeDenialRequiresRevocation(denial, 'owner-a', 'owner-a', 4, 4)).toBe(true);
      expect(homeDenialRequiresRevocation(denial, 'owner-a', 'owner-b', 4, 4)).toBe(false);
      expect(homeDenialRequiresRevocation(denial, 'owner-a', 'owner-a', 4, 5)).toBe(false);
    }
    for (const transient of ['rate-limited', 'unavailable', null, undefined, 'random']) {
      expect(homeDenialRequiresRevocation(transient, 'owner-a', 'owner-a', 4, 4)).toBe(false);
    }
    const hook = code('src/components/social/useHomeTimeline.ts');
    expect(hook).toContain('homeDenialRequiresRevocation(');
    expect(hook).toContain('await revokeOwnerDeviceFeeds(qc, id)');
    expect(hook).toContain("setPending({ posts: [], gap: false })");
    expect(hook).not.toMatch(/homeDenialRequiresRevocation\([^)]*firstPageAtDispatch/s);
  });

  test('unfiltered live arrivals do not speculatively fetch remote media before owner filters decide visibility', () => {
    const hook = code('src/components/social/useHomeTimeline.ts');
    expect(hook).not.toContain('new Image()');
    expect(hook).not.toContain('preload(fresh)');
    expect(hook).not.toContain('preload([post])');
    expect(hook).toContain('const shownPending = useShownPosts(pending.posts)');
  });

  test('provider edits refresh waiting previews without automatically revealing them', () => {
    const waiting = posts('waiting', 'other');
    const provider = [{ ...waiting[0], paragraphs: ['edited externally'] }];
    const updated = refreshedHomeHead(waiting, provider);
    expect(updated.map(p => p.paragraphs[0])).toEqual(['edited externally', 'other']);
    const hook = code('src/components/social/useHomeTimeline.ts');
    expect(hook).toContain('posts: refreshedHomeHead(w.posts, r.posts)');
    expect(hook).toContain('if (waiting.posts.some(p => latestIds.has(p.id)))');
  });

  test('Home checks a durable owner+generation witness before read and after enrichment', () => {
    const s = code('src/lib/fedizen.functions.ts');
    const home = s.slice(s.indexOf('export const getFedizenHome = '), s.indexOf('export const getGroupedNotifications ='));
    expect(home).toContain('captureOwnerGrantWitness(context.userId, t.access_token)');
    expect(home).toContain('epoch.accountReadEpoch(homeAccount)');
    expect(home).toContain('epoch.isCurrentReadEpoch(homeAccount, homeReadEpoch)');
    expect(home).toContain('mayPublishAfterDurableGrantCheck(localHomeCurrent, grantWitness)');
    expect(home.indexOf('captureOwnerGrantWitness(')).toBeLessThan(home.indexOf('Promise.all([fedizenGet('));
    expect(home.indexOf('mayPublishAfterDurableGrantCheck(')).toBeLessThan(home.lastIndexOf('  return {'));
  });

  test('native Home retains a provider-fresh REST authorization check and handles native grant denial', () => {
    const home = code('src/components/social/useFedizen.ts');
    const native = code('src/components/social/useNativeNewPosts.ts');
    const desktop = code('src/components/social/FedizenFeed.tsx');
    expect(home).toContain("document.addEventListener('visibilitychange', checkOnReturn)");
    expect(home).toContain('void q.refetch()');
    expect(home).toContain("if (status === 'disconnected' || status === 'authorization-unverified')");
    expect(home).toContain('void revokeOwnerDeviceFeeds(qc, id)');
    expect(home).toContain('setBlockedNative({ uid: id, generation: device.grantGeneration })');
    expect(home).toContain('safeHome?.connected && !nativeBlocked ? nativeQuery.data?.pages : undefined');
    expect(native).toContain('onAuthorityFailure(r.status)');
    expect(native).toContain('deviceCacheEpoch(id) !== requestEpoch');
    expect(desktop).toContain('f.onNativeAuthorityFailure');
  });

  test('status reads are never retained as a provider visibility witness', () => {
    const transport = code('src/lib/fedizen.server.ts');
    const rate = code('src/lib/fedizen-rate-limit.ts');
    expect(transport).toContain('const requiresProviderRead = isStatus || !!opts.freshProvider');
    expect(transport).toContain('requiresProviderRead ? 0 : reuseFor(path)');
    expect(transport).not.toContain('cachedStatus(account, path)');
    expect(transport).not.toContain('keepStatus(account, path');
    expect(rate).not.toContain('export function cachedStatus');
  });

  test('polling uses the existing live request; fresh provider without extra moderation poll', () => {
    const api = code('src/lib/fedizen.functions.ts');
    const head = api.slice(api.indexOf('export const getFedizenHomeLatest'), api.indexOf('/** Feed enrichment lives'));
    expect(head).toContain("fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20', { freshProvider: true })");
    expect(head).not.toContain('readSpotlightModeration');
    const hub = code('src/lib/live-hub.server.ts');
    expect(hub).toContain("fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20', { freshProvider: true })");
    const transport = code('src/lib/fedizen.server.ts');
    expect(transport).toContain("const requiresProviderRead = isStatus || !!opts.freshProvider");
    expect(transport).toContain('requiresProviderRead ? 0 : reuseFor(path)');
  });

  test('pending preview and its author faces are never shared across Atlas owner or moderation epoch', () => {
    const hook = code('src/components/social/useHomeTimeline.ts');
    expect(hook).toContain('useSyncExternalStore(subscribeEpoch, readEpoch, () => 0)');
    expect(hook).toContain('waitingState.ownerId === id && waitingState.epoch === cacheEpoch');
    expect(hook).toContain('previous.ownerId === id && previous.epoch === cacheEpoch');
    expect(hook).toContain('deviceCacheEpoch(id) !== cacheEpoch');
    expect(hook).toContain('activeUser.current !== id');
    expect(hook).toContain('state.current = { posts, pending, slowMode, enabled }');
  });

  test('a concurrent 401 on notifications cannot leak a partial 200 Home body', () => {
    const server = code('src/lib/fedizen.functions.ts');
    const home = server.slice(server.indexOf('export const getFedizenHome = '),
      server.indexOf('export const getGroupedNotifications = '));
    expect(home).toContain("if (error === 'expired' || error === 'needs-permission') return {");
    expect(home).toContain('posts: [], notices: [], error,');
    const latest = server.slice(server.indexOf('export const getFedizenHomeLatest'),
      server.indexOf('/** Feed enrichment lives'));
    expect(latest).toContain('const combinedError = fedizenReadError(r?.status ?? 0, n?.status ?? 0)');
    expect(latest).toContain("combinedError === 'expired' || combinedError === 'needs-permission'");
    // A 401/403 from either request is definitive even when the simultaneous
    // other request is 429/503; its classification must precede transient errors.
    expect(latest.indexOf('const combinedError')).toBeGreaterThan(-1);
    expect(latest.indexOf('const combinedError'))
      .toBeLessThan(latest.indexOf('if (!r || r.status !== 200)'));
  });

  test('Home focus and explicit Retry cannot bypass older/native content invalidation', () => {
    const home = code('src/components/social/useFedizen.ts');
    const timeline = code('src/components/social/useHomeTimeline.ts');
    const passive = code('src/components/social/useFeeds.ts');
    expect(home).toContain('refetchOnWindowFocus: false');
    expect(home).toContain('void revokeOwnerDeviceFeeds(qc, id)');
    expect(timeline).toContain("document.addEventListener('visibilitychange', visible)");
    expect(timeline).toContain('homeHeadHasMissingEntries(');
    expect(passive).toContain("queryKey: ['fedizen-home', uid], enabled: false");
  });

  test('follow and unfollow actions invalidate only the initiating owner, including delayed completion', () => {
    for (const path of ['src/components/social/useFollowBack.ts', 'src/components/social/useFediProfile.ts']) {
      const hook = code(path);
      expect(hook).toContain('onSuccess: (r, { ownerId,');
      expect(hook).toContain('void revokeOwnerDeviceFeeds(qc, ownerId)');
      expect(hook).not.toContain("qc.invalidateQueries({ queryKey: ['fedizen-home'] })");
      expect(hook).toContain("qc.invalidateQueries({ queryKey: ['fedizen-followed-handles', ownerId] })");
    }
  });

  test('older-page provider denials fence the entire owner feed; stale in-flight pages cannot rehydrate', () => {
    const hook = code('src/components/social/useHomeTimeline.ts');
    expect(hook).toContain('const issuedEpoch = deviceCacheEpoch(ownerId)');
    expect(hook).toContain('activeUser.current !== ownerId || deviceCacheEpoch(ownerId) !== issuedEpoch');
    expect(hook).toContain('page.error, ownerId, activeUser.current, issuedEpoch, deviceCacheEpoch(ownerId)');
    expect(hook).toContain('await revokeOwnerDeviceFeeds(qc, ownerId)');
    expect(homeDenialRequiresRevocation('expired', 'owner-a', 'owner-a', 1, 1)).toBe(true);
    expect(homeDenialRequiresRevocation('needs-permission', 'owner-a', 'owner-a', 1, 1)).toBe(true);
    expect(homeDenialRequiresRevocation('rate-limited', 'owner-a', 'owner-a', 1, 1)).toBe(false);
  });

  test('post removals revoke all owner feed families, including native Home and older cursor pages', () => {
    const hook = code('src/components/social/useHomeTimeline.ts');
    expect(hook).toContain('homeHeadHasMissingEntries([...waiting.posts, ...cached.posts], r.posts)');
    expect(hook).toContain('await revokeOwnerDeviceFeeds(qc, id)');
    const policy = code('src/lib/device-cache-policy.ts');
    expect(policy).toContain("'bonfire-native-home', 'bonfire-native-details'");
    expect(policy).toContain("'fedizen-home', 'fedizen-foryou', 'fedizen-local'");
  });
});
