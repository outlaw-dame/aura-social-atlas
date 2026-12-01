/**
 * A successful Atlas moderation or post-edit/delete action makes the saved
 * Home/For You/Local response unsafe to replay. Invalidate disk FIRST,
 * synchronously fence all delayed local writes, and notify other tabs.
 *
 * Keep this narrowly scoped to feed-derived queries: clearing every owner
 * query after each keyword edit would discard settings and multiply REST
 * reads needlessly. The existing live moderation/semantic filter still runs
 * on every rendered card; this just removes pre-change browser snapshots.
 */
import type { QueryClient } from '@tanstack/react-query';
import { clearDeviceFeedCache, deviceCacheEpoch } from './device-feed-cache';
import { broadcastDeviceCacheClear } from './device-cache-signals';

/**
 * A new Home/For You/Local reader must not inherit an in-memory page from
 * another mount, even if Fedizen's OAuth grant is unchanged. Those pages may
 * predate an external provider block, mute, deletion or audience revision.
 * The status lookup and on-disk grant generation are NOT content witnesses.
 *
 * Cancel and REMOVE the first page, every older cursor, and Home's native
 * GraphQL pages and hydrated details BEFORE its new reader is marked ready.
 * A fresh first page cannot authorize previously rendered older/native cards.
 * Keep all other owner queries, settings, messages and other users untouched.
 */
export async function discardUnverifiedFirstPage(
  qc: QueryClient, uid: string, feed: 'home' | 'foryou' | 'local',
): Promise<void> {
  if (!uid) return;
  const heads = feed === 'home'
    ? new Set(['fedizen-home', 'bonfire-native-home', 'bonfire-native-details'])
    : new Set([feed === 'foryou' ? 'fedizen-foryou' : 'fedizen-local']);
  const select = { predicate: (q: { queryKey: readonly unknown[] }) =>
    q.queryKey.length >= 2 && heads.has(String(q.queryKey[0])) && q.queryKey[1] === uid };
  await qc.cancelQueries(select);
  qc.removeQueries(select);
}

const FEED_KEYS = new Set([
  'fedizen-home', 'fedizen-foryou', 'fedizen-local', 'fedizen-circle-feed',
  'fedizen-tag-feed', 'bonfire-native-home', 'bonfire-native-details',
  'fedizen-saved', 'fedizen-search-posts',
  // A denied grant also invalidates private message summaries, notification
  // bodies, and pending follow requests on every tab for this owner.
  'fedizen-messages', 'fedizen-notification-groups', 'fedizen-follow-requests',
  // Owner-only settings and membership are also private presentations.
  'fedizen-circles', 'fedizen-circle', 'fedizen-circles-with',
  'fedizen-audiences', 'fedizen-blocks', 'fedizen-mutes',
  'fedizen-followed-tags', 'fedizen-who-reacted',
  'fedizen-liked', 'fedizen-post-source',
  // After owner moderation, disconnect or grant rotation, previously
  // authorized conversations and external-origin replies contain body text
  // that must not remain in the same-owner in-memory query cache.
  'fedizen-thread', 'origin-replies',
]);

/** Only caller-owned queries whose content could embed newly hidden posts. */
export function isOwnerDeviceFeedQuery(key: readonly unknown[], uid: string): boolean {
  return key.length >= 2 && FEED_KEYS.has(String(key[0])) && key[1] === uid;
}

export async function revokeOwnerDeviceFeeds(qc: QueryClient, uid: string): Promise<void> {
  if (!uid) return;
  // The local generation changes before any awaited operation.
  const disk = clearDeviceFeedCache(uid);
  broadcastDeviceCacheClear(uid);
  const select = { predicate: (q: { queryKey: readonly unknown[] }) =>
    isOwnerDeviceFeedQuery(q.queryKey, uid) };
  // Cancel an in-flight authorized response before it can reinsert the
  // pre-mutation content. Remove the old pages including older cursors.
  await qc.cancelQueries(select);
  // A mounted QueryObserver may keep presenting its previous result after
  // removeQueries; deleting it also makes the caller's subsequent invalidate
  // miss the active query entirely. Reset active owners synchronously (empty
  // state) and let their observers fetch a new authoritative provider result.
  // Inactive entries have no reader and can be removed without refetching.
  const active = { ...select, type: 'active' as const };
  const inactive = { ...select, type: 'inactive' as const };
  const refreshing = qc.resetQueries(active, { cancelRefetch: true });
  qc.removeQueries(inactive);
  // Never delay a moderation action on an unreachable provider; resetQueries
  // has already cleared the old active result synchronously.
  void refreshing.catch(() => {});
  await disk;
}

/**
 * A server-confirmed missing/withdrawn/unverifiable owner grant is not a
 * transient transport failure. This classifier deliberately excludes 429,
 * 503 and individual missing resources: those never imply owner revocation.
 */
export const ownerFeedAuthorizationRefused = (error: unknown): boolean =>
  error === 'authorization-unverified' || error === 'expired' ||
  error === 'needs-permission' || error === 'not-connected';

/**
 * An older feed page can discover revocation after an earlier page was
 * rendered. Clear ALL cached owner representations before propagating that
 * result, but do not let a delayed reply from an earlier device epoch erase
 * a freshly reconnected owner's new session. Caller captures the epoch
 * immediately before its provider request. No per-post checks or retries.
 */
// Source-specific refusal latch: successful unrelated reads do not rehabilitate
// a denied Activity or feed. Bounded to avoid hostile tag/search key growth.
type RefusalLatch = { epoch: number; deniedSources: Set<string>; repopulated: boolean };
const MAX_DENIED_SOURCES = 64;
const SATURATED = '*';
const refusedOwnerEpochs = new WeakMap<QueryClient, Map<string, RefusalLatch>>();
function refusalLatches(qc: QueryClient): Map<string, RefusalLatch> {
  let map = refusedOwnerEpochs.get(qc);
  if (!map) { map = new Map(); refusedOwnerEpochs.set(qc, map); }
  return map;
}
function rememberRefusal(latch: RefusalLatch, sourceKey: string): void {
  if (latch.deniedSources.has(SATURATED)) return;
  if (latch.deniedSources.size >= MAX_DENIED_SOURCES) {
    latch.deniedSources.clear();
    latch.deniedSources.add(SATURATED);
    return;
  }
  latch.deniedSources.add(sourceKey);
}
/** Missing For You sources signal a partial provider read, not recovery.
 * Never unlock denied-source caches on a partial answer. */
function completeOwnerRecovery(result: { error?: unknown; missing?: unknown }): boolean {
  if (result.error) return false;
  if ('connected' in result && result.connected === false) return false;
  if (result.missing === undefined) return true;
  return Array.isArray(result.missing) && result.missing.length === 0;
}
export async function evictRefusedOwnerRead<T extends { error?: unknown }>(
  qc: QueryClient, uid: string, readEpoch: number, sourceKey: string, result: T,
): Promise<T> {
  // Never return an old-generation private body to TanStack Query, even if
  // that delayed response must not evict a newly connected owner's cache.
  // Query cancellation ordinarily handles this, but an uncooperative fetcher
  // or suspended tab may finish late; the final boundary must be independent.
  if (!uid || !sourceKey || readEpoch !== deviceCacheEpoch(uid))
    throw new Error('Private owner read generation superseded');
  const latches = refusalLatches(qc);
  const active = latches.get(uid);
  const complete = completeOwnerRecovery(result);
  if (!ownerFeedAuthorizationRefused(result.error)) {
    if (active?.epoch === readEpoch && active.deniedSources.has(SATURATED)) {
      // Once distinct denials exceed the bounded source map, no successful
      // private body is allowed back until an explicit new cache/grant epoch.
      if (complete) throw new Error('Owner denial source capacity exceeded');
      return result;
    }
    if (complete && active?.epoch === readEpoch) {
      // Only the same source can clear its denial. A different successful
      // source can repopulate owner content, which a NEW denial must purge.
      active.deniedSources.delete(sourceKey);
      active.repopulated = true;
      if (!active.deniedSources.size) latches.delete(uid);
    }
    return result;
  }
  if (active?.epoch === readEpoch) {
    if (active.deniedSources.has(sourceKey) || active.deniedSources.has(SATURATED))
      return result; // duplicate refusal; no refetch cycle
    if (!active.repopulated) {
      rememberRefusal(active, sourceKey);
      return result; // no new private cache content since last purge
    }
  }
  // A NEW refusal after another source successfully repopulated private
  // data is fresh negative evidence. Evict ALL owner representations once.
  const purging = revokeOwnerDeviceFeeds(qc, uid);
  const latch: RefusalLatch = {
    epoch: deviceCacheEpoch(uid),
    deniedSources: new Set(active?.deniedSources ?? []),
    repopulated: false,
  };
  rememberRefusal(latch, sourceKey);
  latches.set(uid, latch);
  while (latches.size > 1_000) latches.delete(latches.keys().next().value!);
  await purging;
  return result;
}
