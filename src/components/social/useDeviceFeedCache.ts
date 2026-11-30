import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getFedizenDeviceCacheStatus } from '@/lib/fedizen.functions';
import {
  deviceCacheEpoch, readDeviceCacheFence, readDeviceFeed, subscribeDeviceCacheEpoch,
  validGrantGeneration, type DeviceFeed,
} from '@/lib/device-feed-cache';
import { clearHomeCache } from '@/lib/home-timeline';
import { discardKeptFeed } from '@/lib/kept-feeds';

/** Authenticated Atlas server status, never a browser-provided identity. */
// The server function is a GET with no arguments. A local structural type keeps
// the hook independent of framework transport's generated callback overloads.
type VerifiedStatus = {
  connected: boolean; handle: string | null; cacheGeneration: string | null;
  canWrite?: boolean; nativeReadEnabled?: boolean; conditionalLocalEnabled?: boolean;
};

type CachedCandidate = {
  data: { posts: unknown[]; next?: string; kept: true; error?: unknown };
  savedAt: number;
};
type Done = {
  uid: string; epoch: number; status: VerifiedStatus | null;
  restored: boolean; fenceVersion: number | null;
  /** Untrusted on-disk bytes, ONLY for the server-validated Local digest proposal. */
  candidate: CachedCandidate | null;
};
/**
 * One small authenticated, server-side grant-state check before any persisted
 * private feed is hydrated. Concurrent feed mounts coalesce the status request
 * through the SAME TanStack key, even across Home, Local and For You.
 *
 * A clear invalidates the epoch synchronously, hiding prior data before the
 * effect re-reads current identity. IMPORTANT: verifying an OAuth grant does
 * NOT verify that the provider's moderation or deletion state has not changed.
 * Restored posts are never inserted into a renderable query. Local can offer
 * its verified-grant-bound bytes as a CONDITIONAL PROPOSAL to the server, but
 * only the server's freshly re-read page can release them for display.
 */
export function useDeviceFeedReady(uid: string | undefined, feed: DeviceFeed): {
  ready: boolean; ownerHandle: string | null; grantGeneration: string | null;
  status: VerifiedStatus | null; restored: boolean; fenceVersion: number | null;
  candidate: CachedCandidate | null;
} {
  const qc = useQueryClient();
  const statusFn = useServerFn(getFedizenDeviceCacheStatus);
  const statusRef = useRef(statusFn);
  statusRef.current = statusFn;
  const subscribe = useCallback((onChange: () => void) => subscribeDeviceCacheEpoch(uid ?? '', onChange), [uid]);
  const current = useCallback(() => uid ? deviceCacheEpoch(uid) : 0, [uid]);
  const epoch = useSyncExternalStore(subscribe, current, () => 0);
  const [done, setDone] = useState<Done | null>(null);
  useEffect(() => {
    if (!uid) return;
    let active = true;
    // Unbound localStorage feed snapshots cannot be safely used after a grant
    // replacement. The database migration uses only handle-bound records.
    if (feed === 'home') clearHomeCache(uid);
    else discardKeptFeed(uid, feed);
    const key = [feed === 'home' ? 'fedizen-home' : feed === 'foryou' ? 'fedizen-foryou' : 'fedizen-local', uid];
    // Even with the SAME owner and consent, a previous in-memory TanStack
    // page is not a current moderation or deletion witness. Remove it before
    // declaring this new reader ready, regardless of its staleTime (Home was
    // Infinity). This also fences a first-page request from the old mount.
    const evicted = qc.cancelQueries({ queryKey: key, exact: true }).then(() => {
      qc.removeQueries({ queryKey: key, exact: true });
    });
    void qc.fetchQuery({
      queryKey: ['fedizen-device-cache-status', uid],
      queryFn: () => statusRef.current(),
      // Always check server grant state on a new hydrate, not a cached identity
      // from an earlier OAuth connection. Concurrent fetches still join.
      staleTime: 0,
      retry: false,
    }).then(async identity => {
      const status = identity as VerifiedStatus;
      const handle = status.connected && typeof status.handle === 'string' && status.handle
        ? status.handle : null;
      const generation = validGrantGeneration(status.cacheGeneration) ? status.cacheGeneration : null;
      const previousOwner = qc.getQueryData<{ handle: string | null; generation: string | null }>(['fedizen-cache-owner', uid]);
      if (!previousOwner || previousOwner.handle !== handle || previousOwner.generation !== generation) {
        // The first verified identity is not enough to trust an unscoped
        // in-memory query, and the Fedizen account can change under the same
        // Atlas uid. Cancel every stale owner response before hydration.
        // Never let an old
        // in-flight query settle after the new identity was verified.
        const mine = { predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey.includes(uid) &&
          q.queryKey[0] !== 'fedizen-device-cache-status' };
        await qc.cancelQueries(mine);
        qc.removeQueries(mine);
      }
      await evicted;
      if (!active || epoch !== deviceCacheEpoch(uid)) return;
      // The last verified handle is account-scoped React Query state; no
      // unbounded process-level map can retain it after sign-out.
      qc.setQueryData(['fedizen-cache-owner', uid], { handle, generation });
      // Each writer carries the durable fence generation observed during this
      // authenticated hydration. A different tab can rotate it at any time.
      const fenceVersion = handle && generation ? await readDeviceCacheFence(uid) : null;
      if (!active || epoch !== deviceCacheEpoch(uid)) return;
      qc.setQueryData(['atlas-device-fence', uid], fenceVersion);
      // Only Local has an exact server-side current-page comparison. No
      // client-side Home/For You fallback can attest to external Fedizen
      // block, mute, delete or audience changes. Skip their IDB reads.
      const snapshot = feed === 'local' && !!status.conditionalLocalEnabled &&
        handle && generation && fenceVersion !== null
        ? await readDeviceFeed<{ posts: unknown[]; next?: string; error?: unknown }>(
          uid, feed, handle, generation) : null;
      if (!active || epoch !== deviceCacheEpoch(uid)) return;
      // Provisional bytes are NOT rendered. An unchanged envelope from the
      // owner-authenticated Fedizen read is required to adopt this candidate.
      setDone({ uid, epoch, status, restored: !!snapshot, fenceVersion,
        candidate: snapshot });
    }).catch(async () => {
      if (!active || epoch !== deviceCacheEpoch(uid)) return;
      // A failed status lookup cannot authorize ANY old in-memory snapshot.
      // Cancel all owner queries, not just the active feed. The authenticated
      // server read remains available, but nothing previously cached can show.
      const mine = { predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey.includes(uid) &&
        q.queryKey[0] !== 'fedizen-device-cache-status' };
      await qc.cancelQueries(mine);
      qc.removeQueries(mine);
      if (active && epoch === deviceCacheEpoch(uid)) setDone({
        uid, epoch, status: null, restored: false, fenceVersion: null, candidate: null,
      });
    });
    return () => { active = false; };
  }, [uid, feed, epoch, qc]);
  const ready = !!uid && done?.uid === uid && done?.epoch === epoch;
  const status = ready ? done?.status ?? null : null;
  return {
    ready,
    ownerHandle: status?.connected ? status.handle : null,
    grantGeneration: status?.connected && validGrantGeneration(status.cacheGeneration)
      ? status.cacheGeneration : null,
    status,
    restored: ready && !!done?.restored,
    fenceVersion: ready ? done?.fenceVersion ?? null : null,
    candidate: ready ? done?.candidate ?? null : null,
  };
}
