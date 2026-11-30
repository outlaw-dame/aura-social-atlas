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
import { clearDeviceFeedCache } from './device-feed-cache';
import { broadcastDeviceCacheClear } from './device-cache-signals';

const FEED_KEYS = new Set([
  'fedizen-home', 'fedizen-foryou', 'fedizen-local', 'fedizen-circle-feed',
  'fedizen-tag-feed', 'bonfire-native-home', 'bonfire-native-details',
  'fedizen-saved', 'fedizen-search-posts',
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
  qc.removeQueries(select);
  await disk;
}
