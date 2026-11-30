import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { useEffect, useRef, useState } from 'react';
import { clearKeptFeeds } from '@/lib/kept-feeds';
import { clearHomeCache, savedHome } from '@/lib/home-timeline';
import { clearDeviceFeedCache, deviceCacheEpoch, writeDeviceFeed } from '@/lib/device-feed-cache';
import { useAtlasAuth } from './AuthState';
import { disconnectFedizen, getFedizenHome, getFedizenMessages, startFedizenConnect, type FedizenHome } from '@/lib/fedizen.functions';
import { getNativeBonfireSnapshot, getNativeBonfireHomeContinuation, getNativeHomeDetails } from '@/lib/bonfire-private.functions';
import { mergeNativeBonfirePages, nativeCardsToRead, nextNativeHomeCursor, reconcileCachedHome, withNativeDetails, reconcileNativeContinuationStatus, shouldRequestNativeBonfireHome } from '@/lib/bonfire-native-presentation';
import { isEmbeddedPreview } from '@/lib/bonfire-auth';
import { broadcastDeviceCacheClear } from '@/lib/device-cache-signals';
import { useDeviceFeedReady } from './useDeviceFeedCache';

/** Personal, server-authorized Fedizen feed; cached only under the Atlas user ID. */
export function useFedizen() {
  const { user } = useAtlasAuth();
  const qc = useQueryClient();
  const home = useServerFn(getFedizenHome), start = useServerFn(startFedizenConnect), drop = useServerFn(disconnectFedizen);
  const nativeHome = useServerFn(getNativeBonfireSnapshot);
  const nativeContinuation = useServerFn(getNativeBonfireHomeContinuation);
  const nativeDetails = useServerFn(getNativeHomeDetails);
  const [actionError, setActionError] = useState<{ userId: string; message: string } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const pending = useRef(false);
  // A disconnected Home should purge once per owner transition, not loop when
  // the cache generation change triggers another authenticated status read.
  const purgedDisconnected = useRef<string | null>(null);
  const id = user?.id;
  const key = ['fedizen-home', id] as const;
  // Home now shares an account+Fedizen-handle-bound IndexedDB store with
  // For You and Local. The authenticated Atlas status read runs BEFORE any
  // persisted Home can become visible. Legacy unbound localStorage is removed.
  const device = useDeviceFeedReady(id, 'home');
  const q = useQuery({
    queryKey: key,
    queryFn: async () => {
      if (!id) throw new Error('Atlas user is not signed in.');
      const r = await home({ data: { expectedAtlasUserId: id } });
      return savedHome(r, qc.getQueryData<FedizenHome>(key), qc.getQueryState(key)?.dataUpdatedAt ?? 0);
    },
    enabled: !!id && device.ready,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  // Store only a complete, current, owner-matching server answer, not the
  // restored copy or the server's fallback during upstream failure.
  useEffect(() => {
    if (!id || !device.ready || !q.data) return;
    if (!q.data.connected) {
      if (purgedDisconnected.current !== id) {
        purgedDisconnected.current = id;
        clearHomeCache(id); clearKeptFeeds(id);
        void clearDeviceFeedCache(id);
      }
      return;
    }
    purgedDisconnected.current = null;
    if (!device.ownerHandle || q.data.accountHandle !== device.ownerHandle ||
      q.data.error || q.data.savedAt || !q.data.posts.length || !q.dataUpdatedAt) return;
    const generation = deviceCacheEpoch(id);
    const response = q.data;
    const savedAt = q.dataUpdatedAt;
    const t = setTimeout(() => {
      void writeDeviceFeed(id, 'home', device.ownerHandle!, response, savedAt, generation);
    }, 800);
    return () => clearTimeout(t);
  }, [id, device.ready, device.ownerHandle, q.data, q.dataUpdatedAt]);

  // Cached Home is never allowed to override a changed connection, changed
  // native-read flag, or revoked grant. Reconciliation reads ONLY Atlas status.
  useEffect(() => {
    if (!id || !device.ready || !device.status) return;
    const { refetch, patch } = reconcileCachedHome(qc.getQueryData<FedizenHome>(key), device.status);
    if (refetch) void qc.refetchQueries({ queryKey: key, exact: true });
    else if (patch) qc.setQueryData<FedizenHome | undefined>(key, prev => prev ? { ...prev, ...patch } : prev);
    // key is derived from id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, device.ready, device.status, qc]);
  // Hide old in-memory Home while verifying the owner. If the identity changed,
  // never reveal the previous Fedizen account's cards during revalidation.
  const safeHome = device.ready && q.data &&
    (q.data.connected === false ||
      (device.status?.connected && q.data.accountHandle === device.ownerHandle) ||
      // If the separate identity lookup failed, the hydration gate first
      // removed ALL old Home data. This is a newly fetched server response,
      // not a browser snapshot or an assumed authorization.
      (!device.status && q.data.connected && !q.data.savedAt &&
        !(q.data as FedizenHome & { kept?: boolean }).kept)) ? q.data : undefined;
  const nativeKey = ['bonfire-native-home', id] as const;
  const nativeQuery = useInfiniteQuery({
    queryKey: nativeKey,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      if (!id) throw new Error('Atlas user is not signed in.');
      if (pageParam === null) {
        return nativeHome({ data: { expectedAtlasUserId: id } });
      }
      const page = await nativeContinuation({
        data: { expectedAtlasUserId: id, after: pageParam },
      });
      // A definitive server-side denial/revocation supersedes a cached
      // nativeReadEnabled flag. Fail closed immediately, even when the REST
      // status was fetched shortly before the operator disabled native reads.
      // A merely unavailable page keeps earlier valid posts untouched.
      if (page.status !== 'available') {
        if (page.status !== 'unavailable') {
          qc.setQueryData<FedizenHome | undefined>(key, previous =>
            reconcileNativeContinuationStatus(previous, page.status));
        }
        throw new Error('Native Home continuation unavailable');
      }
      return page;
    },
    getNextPageParam: (_last, pages, _lastParam, pageParams) =>
      nextNativeHomeCursor(pages, pageParams),
    enabled: shouldRequestNativeBonfireHome(!!id && device.ready, safeHome),
    staleTime: 60_000,
    retry: false,
  });
  // Cards that weren't read in time on the first load (GraphQL-only, Share only): their details are read right after,
  // with a longer allowance, and replace them in place.
  const merged = mergeNativeBonfirePages(safeHome ?? { connected: false, accountHandle: null, posts: [], notices: [] }, nativeQuery.data?.pages);
  // Details already read stay applied while the next set is fetched, and aren't asked for again.
  const [readDetails, setReadDetails] = useState<Record<string, import('@/lib/fedizen-feed').FedizenPost>>({});
  const toRead = nativeCardsToRead(merged).filter(ref => !readDetails[ref]);
  const details = useQuery({
    queryKey: ['bonfire-native-details', id, toRead.join(',')] as const,
    queryFn: async () => {
      if (!id) throw new Error('Atlas user is not signed in.');
      const r = await nativeDetails({ data: { expectedAtlasUserId: id, statusIds: toRead } });
      return r.status === 'available' ? r.posts : {};
    },
    enabled: !!id && toRead.length > 0,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (details.data && Object.keys(details.data).length) setReadDetails(d => ({ ...d, ...details.data }));
  }, [details.data]);
  useEffect(() => { setReadDetails({}); }, [id]);
  const embedded = typeof window !== 'undefined' && isEmbeddedPreview();

  return {
    signedIn: !!id,
    /** The Atlas account Home belongs to (positions and markers are kept under it). */
    userId: id,
    loading: !!id && (!device.ready || q.isLoading || !safeHome),
    data: safeHome,
    /** When the first page was fetched (or saved on this device, when Home opened on that). */
    updatedAt: q.dataUpdatedAt,
    native: withNativeDetails(merged, readDetails),
    /** Reads native Home again from its first page (after new posts were found). */
    refreshNative: () => (shouldRequestNativeBonfireHome(!!id && device.ready, safeHome) ? nativeQuery.refetch().then(() => undefined) : Promise.resolve()),
    loadingMoreNative: nativeQuery.isFetchingNextPage,
    hasMoreNative: nativeQuery.hasNextPage,
    moreNativeError: nativeQuery.isFetchNextPageError,
    loadMoreNative: () => {
      if (id && shouldRequestNativeBonfireHome(device.ready, safeHome) && nativeQuery.hasNextPage && !nativeQuery.isFetching) {
        void nativeQuery.fetchNextPage();
      }
    },
    nativeQueryError: nativeQuery.isError,
    // Only expose a message to the account which initiated the operation.
    error: actionError && actionError.userId === id ? actionError.message : null,
    actionBusy,
    embedded,
    queryError: q.isError,
    retry: () => { void q.refetch(); if (shouldRequestNativeBonfireHome(!!id && device.ready, safeHome)) void nativeQuery.refetch(); },
    connect: async () => {
      if (!id || pending.current) return;
      pending.current = true;
      setActionBusy(true);
      setActionError(null);
      try {
        const result = await start({ data: { origin: window.location.origin, expectedAtlasUserId: id } });
        if (!result.url) {
          setActionError({ userId: id, message: result.error || 'Fedizen connection was not started.' });
          return;
        }
        // The redirect target is returned by our server, which checks the
        // exact callback and request Origin before registering OAuth state.
        // A reconnect can replace the Fedizen owner even if the Atlas UID remains.
        clearHomeCache(id); clearKeptFeeds(id);
        await clearDeviceFeedCache(id);
        broadcastDeviceCacheClear(id);
        window.location.assign(result.url);
      } catch {
        setActionError({ userId: id, message: 'Could not connect to Fedizen. Please try again.' });
      } finally {
        pending.current = false;
        setActionBusy(false);
      }
    },
    disconnect: async () => {
      if (!id || pending.current) return;
      pending.current = true;
      setActionBusy(true);
      setActionError(null);
      try {
        await drop({ data: { expectedAtlasUserId: id } });
        // Cancel old user-bound reads before dropping their private responses;
        // an in-flight GET must not repopulate the cache after disconnect.
        // For You and pinned circles hold the same account's private posts; their views fall back to "Connect
        // Fedizen" when they read again.
        const personal = [['fedizen-foryou', id], ['fedizen-circle-feed', id], ['fedizen-tag-feed', id], ['fedizen-followed-tags', id]] as const;
        await Promise.all([
          qc.cancelQueries({ queryKey: key, exact: true }),
          qc.cancelQueries({ queryKey: ['fedizen-viewer', id], exact: true }),
          qc.cancelQueries({ queryKey: nativeKey, exact: true }),
          ...personal.map(k => qc.cancelQueries({ queryKey: k })),
        ]);
        // A stale verified avatar/handle must not survive disconnect.
        qc.setQueryData(['fedizen-viewer', id], { connected: false, viewer: null });
        qc.removeQueries({ queryKey: nativeKey, exact: true });
        for (const k of personal) qc.removeQueries({ queryKey: k });
        const disconnected: FedizenHome = {
          connected: false, accountHandle: null, posts: [], notices: [],
        };
        qc.setQueryData(key, disconnected);
        clearHomeCache(id); clearKeptFeeds(id);
        // Never reuse the previous Fedizen identity after disconnect/reconnect.
        qc.removeQueries({ queryKey: ['fedizen-cache-identity', id], exact: true });
        await clearDeviceFeedCache(id);
        broadcastDeviceCacheClear(id);
      } catch {
        setActionError({ userId: id, message: 'Could not disconnect Fedizen. Please try again.' });
      } finally {
        pending.current = false;
        setActionBusy(false);
      }
    },
  };
}

/** Direct conversations from the person's Fedizen account, for Messages. Loaded only when Messages is opened. */
export function useFedizenMessages(enabled = true) {
  const { user } = useAtlasAuth();
  const read = useServerFn(getFedizenMessages);
  const id = user?.id;
  const q = useQuery({
    queryKey: ['fedizen-messages', id],
    queryFn: () => { if (!id) throw new Error('Atlas user is not signed in.'); return read({ data: { expectedAtlasUserId: id } }); },
    enabled: !!id && enabled, staleTime: 30_000,
  });
  return { data: q.data, loading: !!user && enabled && q.isLoading, queryError: q.isError, retry: () => { void q.refetch(); } };
}
