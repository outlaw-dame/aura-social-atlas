import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { useCallback, useEffect, useRef, useState } from 'react';
import { clearKeptFeeds } from '@/lib/kept-feeds';
import { clearHomeCache } from '@/lib/home-timeline';
import { clearDeviceFeedCache, deviceCacheEpoch, writeDeviceFeed } from '@/lib/device-feed-cache';
import { useAtlasAuth } from './AuthState';
import { disconnectFedizen, getFedizenHome, getFedizenMessages, startFedizenConnect, type FedizenHome } from '@/lib/fedizen.functions';
import { getNativeBonfireSnapshot, getNativeBonfireHomeContinuation, getNativeHomeDetails, type NativeBonfireSnapshot } from '@/lib/bonfire-private.functions';
import { mergeNativeBonfirePages, nativeCardsToRead, nextNativeHomeCursor, reconcileCachedHome, scopedNativeDetails, withNativeDetails, reconcileNativeContinuationStatus, shouldRequestNativeBonfireHome } from '@/lib/bonfire-native-presentation';
import { isEmbeddedPreview } from '@/lib/bonfire-auth';
import { broadcastDeviceCacheClear } from '@/lib/device-cache-signals';
import { useDeviceFeedReady } from './useDeviceFeedCache';
import { revokeOwnerDeviceFeeds, evictRefusedOwnerRead } from '@/lib/device-cache-policy';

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
  // Only a complete first-page server response may be persisted. Live patches
  // to Query data must not reset the apparent age of a stale first page.
  const fullHomeRead = useRef<FedizenHome | null>(null);
  const id = user?.id;
  // An optional native GraphQL authorization failure must suppress old
  // native pages until a NEW OAuth grant generation is verified.
  const [blockedNative, setBlockedNative] = useState<{ uid: string; generation: string | null } | null>(null);
  const key = ['fedizen-home', id] as const;
  // Home now shares an account+Fedizen-handle-bound IndexedDB store with
  // For You and Local. The authenticated Atlas status read runs BEFORE any
  // persisted Home can become visible. Legacy unbound localStorage is removed.
  const device = useDeviceFeedReady(id, 'home');
  const nativeBlocked = !!id && blockedNative?.uid === id &&
    blockedNative.generation === device.grantGeneration;
  const q = useQuery({
    queryKey: key,
    queryFn: async () => {
      if (!id) throw new Error('Atlas user is not signed in.');
      const issuedEpoch = deviceCacheEpoch(id);
      const answer = await home({ data: { expectedAtlasUserId: id } });
      // Home is a private Query producer independent of the newer REST
      // batch readers. Report successful provider-authorized bodies to the
      // SAME owner/source latch before allowing Query to publish them.
      if (answer.connected && !answer.error && (answer.posts.length || answer.notices.length)) {
        await evictRefusedOwnerRead(qc, id, issuedEpoch, 'fedizen-home', answer);
      } else if (deviceCacheEpoch(id) !== issuedEpoch) {
        throw new Error('Home owner generation superseded');
      }
      // A failed upstream read is NOT authorization for an older device or
      // process snapshot: return the current error with an empty feed.
      fullHomeRead.current = answer;
      return answer;
    },
    enabled: !!id && device.ready,
    // The disk write witness stores the exact queryFn result. TanStack's
    // default deep structural sharing may otherwise substitute a prior
    // object even after a successful provider read; preserve exact identity
    // for this bounded first-page authority query only.
    structuralSharing: false,
    // Home cannot be eternally fresh. The VISIBLE Home view's current-head
    // check is the one authoritative focus revalidation: a separate automatic
    // query refetch here can replace the first page before that check detects
    // removed posts, leaving old native/older-cursor pages visible.
    staleTime: 30_000,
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
        // A remote revocation discovered in one tab also invalidates copies
        // that could otherwise remain visible in another open tab.
        void clearDeviceFeedCache(id).then(() => broadcastDeviceCacheClear(id));
      }
      return;
    }
    purgedDisconnected.current = null;
    if (!device.ownerHandle || !device.grantGeneration || device.fenceVersion === null ||
      q.data.accountHandle !== device.ownerHandle ||
      q.data !== fullHomeRead.current || q.data.error || q.data.savedAt ||
      !q.data.posts.length || !q.dataUpdatedAt) return;
    const generation = deviceCacheEpoch(id);
    const response = q.data;
    const savedAt = q.dataUpdatedAt;
    const t = setTimeout(() => {
      void writeDeviceFeed(id, 'home', device.ownerHandle!, device.grantGeneration!, response,
        savedAt, generation, device.fenceVersion);
    }, 800);
    return () => clearTimeout(t);
  }, [id, device.ready, device.ownerHandle, device.grantGeneration,
    device.fenceVersion, q.data, q.dataUpdatedAt]);

  // A same-grant owner status check does not authorize disk content. The
  // device hook clears prior renderable Home data on mount and never inserts
  // a restored page. Reconciliation may only patch an already fetched result.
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
        const epoch = deviceCacheEpoch(id);
        const response = await nativeHome({ data: { expectedAtlasUserId: id } });
        if (deviceCacheEpoch(id) !== epoch)
          throw new Error('Native Home owner generation superseded');
        if (response.status === 'available' && (response.posts.length || response.notices.length))
          await evictRefusedOwnerRead(qc, id, epoch, 'bonfire-native-home',
            { error: undefined, posts: response.posts, notices: response.notices });
        if (response.status === 'authorization-unverified' && deviceCacheEpoch(id) === epoch) {
          // A DB witness failure is not a transient GraphQL outage. Stop
          // presenting prior private pages BEFORE Query publishes the result.
          qc.setQueryData<FedizenHome | undefined>(key, previous =>
            reconcileNativeContinuationStatus(previous, response.status));
          setBlockedNative({ uid: id, generation: device.grantGeneration });
          await revokeOwnerDeviceFeeds(qc, id);
        }
        return response;
      }
      const epoch = deviceCacheEpoch(id);
      const page = await nativeContinuation({
        data: { expectedAtlasUserId: id, after: pageParam },
      });
      // A late previous-epoch native denial must not reset newly authorized
      // Home, and a late successful page must never publish an old body.
      if (deviceCacheEpoch(id) !== epoch)
        throw new Error('Native continuation owner generation superseded');
      if (page.status === 'available' && page.posts.length)
        await evictRefusedOwnerRead(qc, id, epoch, 'bonfire-native-home:older',
          { error: undefined, posts: page.posts });
      // A definitive server-side denial/revocation supersedes a cached
      // nativeReadEnabled flag. Fail closed immediately, even when the REST
      // status was fetched shortly before the operator disabled native reads.
      // A merely unavailable page keeps earlier valid posts untouched.
      if (page.status !== 'available') {
        if (page.status === 'authorization-unverified') {
          qc.setQueryData<FedizenHome | undefined>(key, previous =>
            reconcileNativeContinuationStatus(previous, page.status));
          setBlockedNative({ uid: id, generation: device.grantGeneration });
          await revokeOwnerDeviceFeeds(qc, id);
        } else if (page.status !== 'unavailable') {
          qc.setQueryData<FedizenHome | undefined>(key, previous =>
            reconcileNativeContinuationStatus(previous, page.status));
        }
        throw new Error('Native Home continuation unavailable');
      }
      return page;
    },
    getNextPageParam: (_last, pages, _lastParam, pageParams) =>
      nextNativeHomeCursor(pages, pageParams),
    enabled: !nativeBlocked && shouldRequestNativeBonfireHome(!!id && device.ready, safeHome),
    staleTime: 60_000,
    retry: false,
  });
  // Cards that weren't read in time on the first load (GraphQL-only, Share only): their details are read right after,
  // with a longer allowance, and replace them in place.
  const merged = mergeNativeBonfirePages(safeHome ?? { connected: false, accountHandle: null, posts: [], notices: [] },
    safeHome?.connected && !nativeBlocked ? nativeQuery.data?.pages : undefined);
  // Derived detail bodies are bound to the EXACT authorization generation,
  // not cleared only after React paints. The old implementation used an
  // effect, allowing an old detail with the same statusRef into one render.
  const detailScope = JSON.stringify([
    id, device.grantGeneration, device.fenceVersion, id ? deviceCacheEpoch(id) : null,
  ]);
  const activeDetailScope = useRef(detailScope);
  activeDetailScope.current = detailScope;
  type DetailPost = import('@/lib/fedizen-feed').FedizenPost;
  const [detailState, setDetailState] = useState<{ scope: string; posts: Record<string, DetailPost> }>({
    scope: detailScope, posts: {},
  });
  const readDetails = scopedNativeDetails(detailState, detailScope);
  const toRead = nativeCardsToRead(merged).filter(ref => !readDetails[ref]);
  const details = useQuery({
    queryKey: ['bonfire-native-details', id, detailScope, toRead.join(',')] as const,
    queryFn: async () => {
      if (!id) throw new Error('Atlas user is not signed in.');
      const epoch = deviceCacheEpoch(id);
      const r = await nativeDetails({ data: { expectedAtlasUserId: id, statusIds: toRead } });
      if (deviceCacheEpoch(id) !== epoch)
        throw new Error('Native detail owner generation superseded');
      if (activeDetailScope.current !== detailScope) return { scope: detailScope, posts: {} };
      if (r.status === 'available' && Object.keys(r.posts).length)
        await evictRefusedOwnerRead(qc, id, epoch, 'bonfire-native-details',
          { error: undefined, posts: Object.values(r.posts) });
      if (r.status === 'disconnected' || r.status === 'authorization-unverified') {
        // Either a confirmed lost grant or unknown durable owner witness
        // invalidates previously stored private details and Home cards.
        if (r.status === 'authorization-unverified')
          setBlockedNative({ uid: id, generation: device.grantGeneration });
        await revokeOwnerDeviceFeeds(qc, id);
      } else if (r.status !== 'available' && r.status !== 'unavailable') {
        // An optional GraphQL permission/feature denial does NOT establish
        // REST revocation. Disable native presentation immediately without
        // deleting valid REST reads or generating a reconnect/refetch storm.
        qc.setQueryData<FedizenHome | undefined>(key, previous =>
          reconcileNativeContinuationStatus(previous, r.status));
      }
      return { scope: detailScope, posts: r.status === 'available' ? r.posts : {} };
    },
    enabled: !!id && toRead.length > 0,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    const result = details.data;
    if (!result || result.scope !== detailScope || !Object.keys(result.posts).length) return;
    setDetailState(previous => ({
      scope: detailScope,
      posts: { ...(previous.scope === detailScope ? previous.posts : {}), ...result.posts },
    }));
  }, [details.data, detailScope]);
  // Native Home's periodic preview is NOT a grant/REST authorization lease.
  // The REST Home check remains active on return to a native Home tab, but
  // never automatically refetches the visible first page on ordinary focus.
  const lastNativeAuthorityCheck = useRef(0);
  useEffect(() => {
    if (!id || !device.ready || !safeHome?.connected ||
      !shouldRequestNativeBonfireHome(true, safeHome)) return;
    let active = true;
    const checkOnReturn = () => {
      if (!active || document.hidden) return;
      const now = Date.now();
      if (now - lastNativeAuthorityCheck.current < 30_000) return;
      lastNativeAuthorityCheck.current = now;
      // This REST read is owner-bound and provider-fresh. A definitive
      // 401/403 enters the existing Home denial path. Avoid an additional
      // steady timer: the native preview uses its existing cadence.
      void q.refetch();
    };
    document.addEventListener('visibilitychange', checkOnReturn);
    window.addEventListener('online', checkOnReturn);
    window.addEventListener('focus', checkOnReturn);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', checkOnReturn);
      window.removeEventListener('online', checkOnReturn);
      window.removeEventListener('focus', checkOnReturn);
    };
  }, [id, device.ready, safeHome?.connected, safeHome?.nativeReadEnabled, q.refetch]);

  const onNativeAuthorityFailure = useCallback((status: NativeBonfireSnapshot['status']) => {
    if (!id || status === 'available' || status === 'unavailable') return;
    if (status === 'disconnected' || status === 'authorization-unverified') {
      // A confirmed disconnect OR unverified Atlas owner grant cannot
      // authorize prior native or REST bodies. Unlike an ordinary provider
      // 503, do not keep previously cached private posts visible.
      if (status === 'authorization-unverified')
        setBlockedNative({ uid: id, generation: device.grantGeneration });
      qc.setQueryData<FedizenHome | undefined>(key, previous =>
        reconcileNativeContinuationStatus(previous, status));
      void revokeOwnerDeviceFeeds(qc, id);
      return;
    }
    // An optional native failure does NOT prove loss of the REST grant.
    // Suppress the old native GraphQL snapshot for the exact owner and
    // OAuth generation, even if a subsequent REST status still advertises
    // native enabled.
    setBlockedNative({ uid: id, generation: device.grantGeneration });
    // Withhold the prior REST fallback until it is freshly authorized.
    qc.setQueryData<FedizenHome | undefined>(key, previous => previous
      ? { ...reconcileNativeContinuationStatus(previous, status)!, posts: [], notices: [] }
      : previous);
    void q.refetch();
  }, [id, qc, q.refetch, device.grantGeneration]);

  const embedded = typeof window !== 'undefined' && isEmbeddedPreview();

  return {
    signedIn: !!id,
    /** The Atlas account Home belongs to (positions and markers are kept under it). */
    userId: id,
    loading: !!id && !q.isError && (!device.ready || q.isLoading || !safeHome),
    data: safeHome,
    /** When the first page was fetched (or saved on this device, when Home opened on that). */
    updatedAt: q.dataUpdatedAt,
    native: withNativeDetails(merged, readDetails),
    onNativeAuthorityFailure,
    /** Reads native Home again from its first page (after new posts were found). */
    refreshNative: () => (!nativeBlocked && shouldRequestNativeBonfireHome(!!id && device.ready, safeHome) ? nativeQuery.refetch().then(() => undefined) : Promise.resolve()),
    loadingMoreNative: nativeQuery.isFetchingNextPage,
    hasMoreNative: nativeQuery.hasNextPage,
    moreNativeError: nativeQuery.isFetchNextPageError,
    loadMoreNative: () => {
      if (id && !nativeBlocked && shouldRequestNativeBonfireHome(device.ready, safeHome) && nativeQuery.hasNextPage && !nativeQuery.isFetching) {
        void nativeQuery.fetchNextPage();
      }
    },
    nativeQueryError: nativeQuery.isError,
    // Only expose a message to the account which initiated the operation.
    error: actionError && actionError.userId === id ? actionError.message : null,
    actionBusy,
    embedded,
    queryError: q.isError,
    retry: () => {
      if (!id) return;
      // An explicit refresh starts from an empty owner-fenced cache rather
      // than letting a new first page coexist with stale native/older pages.
      void revokeOwnerDeviceFeeds(qc, id);
    },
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
        // Fence local and cross-tab reads BEFORE the remote revoke call, which
        // can take seconds. Otherwise other tabs may show old private cards
        // while Fedizen/Supabase is already rotating the owner's grant.
        purgedDisconnected.current = id;
        const diskClear = clearDeviceFeedCache(id); // synchronous epoch bump
        broadcastDeviceCacheClear(id);
        clearHomeCache(id); clearKeptFeeds(id);
        const mine = { predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey.includes(id) };
        await qc.cancelQueries(mine);
        qc.removeQueries(mine);
        // A failed remote revocation must not undo a local privacy fence.
        // The app can fetch afresh if the connection remains usable.
        await drop({ data: { expectedAtlasUserId: id } });
        await diskClear;
        const disconnected: FedizenHome = {
          connected: false, accountHandle: null, posts: [], notices: [],
        };
        qc.setQueryData(key, disconnected);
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
  const qc = useQueryClient();
  const id = user?.id;
  const q = useQuery({
    queryKey: ['fedizen-messages', id],
    queryFn: async () => {
      if (!id) throw new Error('Atlas user is not signed in.');
      const epoch = deviceCacheEpoch(id);
      return evictRefusedOwnerRead(qc, id, epoch, 'fedizen-messages',
        await read({ data: { expectedAtlasUserId: id } }));
    },
    enabled: !!id && enabled, staleTime: 30_000,
  });
  return { data: q.data, loading: !!user && enabled && q.isLoading, queryError: q.isError, retry: () => { void q.refetch(); } };
}
