import {createReadRecovery,homeReadDegraded} from '@/lib/fedizen-read-recovery';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { useCallback, useEffect, useRef, useState } from 'react';
import { clearKeptFeeds } from '@/lib/kept-feeds';
import { clearHomeCache } from '@/lib/home-timeline';
import { clearHomeSnapshot, readHomeSnapshot, VERIFY_PAGES, verifyView, type HomeSnapshot } from '@/lib/home-snapshot';
import { useAtlasAuth } from './AuthState';
import { withdrawDiscoveryGrant } from './originRepliesCache';
import { disconnectFedizen, getFedizenHome, getFedizenMessages, startFedizenConnect, type FedizenHome } from '@/lib/fedizen.functions';
import { getNativeBonfireSnapshot, getNativeBonfireHomeContinuation, getNativeHomeDetails, type NativeBonfireSnapshot } from '@/lib/bonfire-private.functions';
import { mergeNativeBonfirePages, nativeCardsToRead, nextNativeHomeCursor, withNativeDetails, nativeDetailsQueryKey, reconcileNativeContinuationStatus, shouldRequestNativeBonfireHome } from '@/lib/bonfire-native-presentation';
import { isEmbeddedPreview } from '@/lib/bonfire-auth';

/** Personal, server-authorized Fedizen feed; cached only under the Atlas user ID. */
const homeRecovery=createReadRecovery([30_000,60_000,120_000]);
export function useFedizen(active=true) {
  const { user } = useAtlasAuth();
  const qc = useQueryClient();
  const home = useServerFn(getFedizenHome), start = useServerFn(startFedizenConnect), drop = useServerFn(disconnectFedizen);
  const nativeHome = useServerFn(getNativeBonfireSnapshot);
  const nativeContinuation = useServerFn(getNativeBonfireHomeContinuation);
  const nativeDetails = useServerFn(getNativeHomeDetails);
  const [actionError, setActionError] = useState<{ userId: string; message: string } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const pending = useRef(false);
  const id = user?.id;
  const key = ['fedizen-home', id] as const;
  // Home as it was last shown on this device (lib/home-snapshot), shown at once while Fedizen is asked; checked against
  // Fedizen's pages as they arrive (verifyView). Each kept post carries the audience Fedizen sent with it.
  const [restored, setRestored] = useState<HomeSnapshot | null>(null);
  // When it was put on screen: the first fresh read is already on its way, so the new-posts check waits its turn.
  const [restoredAt, setRestoredAt] = useState(0);
  useEffect(() => { setRestored(id ? readHomeSnapshot(id) : null); setRestoredAt(Date.now()); }, [id]);
  const dropRestored = useCallback(() => setRestored(null), []);
  const q = useQuery({
    queryKey: key,
    queryFn: () => {
      if (!id) throw new Error('Atlas user is not signed in.');
      return home({ data: { expectedAtlasUserId: id } });
    },
    enabled: active && !!id,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnMount: 'always',
    // Recover only an unavailable first page on foreground/online events.
    // Healthy Home keeps its existing incremental refresh path.
    refetchOnWindowFocus:q=>homeReadDegraded(q.state)?'always':false,
    refetchOnReconnect:q=>homeReadDegraded(q.state)?'always':false,
    refetchInterval:q=>homeRecovery(q,homeReadDegraded(q.state)),
    refetchIntervalInBackground:false,
  });
  // React Query may contain an earlier successful result from another
  // mounted feed observer. Never render its bodies while the current owner
  // is still awaiting the fresh provider read (#344).
  // TanStack Query's observer tracks a fetch after this component mounted;
  // unlike Date.now() comparisons it cannot be bypassed by clock skew or a
  // future-dated SSR/previous-owner cache timestamp.
  const safeHome = q.isFetchedAfterMount && q.isSuccess ? q.data : undefined;
  // Fedizen's answer settles what the kept copy can't: a different or lost account, or a switch between REST and
  // native Home, drops it (and forgets it on this device when the connection is gone).
  useEffect(() => {
    if (!id || !restored || !safeHome) return;
    const gone = !safeHome.connected || safeHome.error === 'expired';
    if (gone || safeHome.accountHandle !== restored.account || (restored.source === 'native') !== (safeHome.nativeReadEnabled === true)) {
      setRestored(null);
      if (gone) clearHomeSnapshot(id);
    }
  }, [id, restored, safeHome]);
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
    enabled: active && shouldRequestNativeBonfireHome(!!id, safeHome),
    // No provider-certified revision for prior native GraphQL Home pages.
    // A previous mount/query observer's success cannot authorize them.
    staleTime: 0, gcTime: 0, refetchOnMount: 'always',
    retry: false,
  });
  // Cards that weren't read in time on the first load (GraphQL-only, Share only): their details are read right after,
  // with a longer allowance, and replace them in place.
  const verifiedNativePages = nativeQuery.isFetchedAfterMount && nativeQuery.isSuccess
    ? nativeQuery.data?.pages : undefined;
  const merged = mergeNativeBonfirePages(safeHome ?? { connected: false, accountHandle: null, posts: [], notices: [] }, verifiedNativePages);
  // Native-only cards require a bounded, current batch read. Never carry a
  // previously hydrated body in React state across Home refresh, grant
  // rotation, or a changed native snapshot for the SAME account (#344).
  // The server already caps this batch at 20 references.
  const toRead = nativeCardsToRead(merged);
  const details = useQuery({
    // dataUpdatedAt has millisecond resolution and can collide on two
    // successful reads. QueryState.dataUpdateCount increments on each
    // successful setData instead; still only a LOCAL refresh generation.
    queryKey: nativeDetailsQueryKey(
      id,
      qc.getQueryState(key)?.dataUpdateCount ?? 0,
      qc.getQueryState(nativeKey)?.dataUpdateCount ?? 0,
      toRead,
    ),
    queryFn: async () => {
      if (!id) throw new Error('Atlas user is not signed in.');
      const r = await nativeDetails({ data: { expectedAtlasUserId: id, statusIds: toRead } });
      if (r.status !== 'available' && r.status !== 'unavailable') {
        qc.setQueryData<FedizenHome | undefined>(key, previous => reconcileNativeContinuationStatus(previous, r.status));
      }
      return r;
    },
    enabled: active && !!id && toRead.length > 0 && !!safeHome,
    // A prior enrichment from GraphQL/REST may have become invisible after
    // an external edit, delete, circle/membership or moderator action.
    staleTime: 0, gcTime: 0, refetchOnMount: 'always',
    retry: false,
    refetchOnWindowFocus: false,
  });
  const verifiedDetails = details.isFetchedAfterMount && details.isSuccess
    ? details.data : undefined;
  const embedded = typeof window !== 'undefined' && isEmbeddedPreview();
  const freshNative = verifiedDetails && verifiedDetails.status !== 'available' && verifiedDetails.status !== 'unavailable'
    ? undefined : withNativeDetails(merged, verifiedDetails?.posts, verifiedDetails?.deniedStatusIds);
  // Until Fedizen answers, Home is the kept copy: connected as the account it was read as.
  const restoredHome: FedizenHome | undefined = restored && !safeHome ? {
    // The kept posts themselves, for a view that reads Home's posts directly (the phone shows REST Home only).
    connected: true, accountHandle: restored.account, posts: restored.posts, notices: [],
    nativeReadEnabled: restored.source === 'native', restored: true,
  } : undefined;
  const keptNative = restored?.source === 'native' ? restored : null;
  // Kept native posts older than what Fedizen has answered for: the next pages are read to check them (VERIFY_PAGES at
  // most); after that many answered pages, any still not sent are taken as gone.
  const [nativeChecks, setNativeChecks] = useState(0);
  useEffect(() => { setNativeChecks(0); }, [id, restored]);
  const nativeSettled = nativeChecks >= VERIFY_PAGES && !nativeQuery.isFetching && !nativeQuery.isFetchNextPageError;
  const nativeView = keptNative && freshNative?.status === 'available'
    ? verifyView(keptNative.posts, freshNative.posts, { complete: !freshNative.homeHasNextPage || nativeSettled })
    : null;
  // Native: a kept copy is shown as native Home until Fedizen's native pages arrive, then checked against them.
  const native: NativeBonfireSnapshot | undefined = keptNative && !freshNative ? {
    status: 'available', identity: { user: keptNative.profile ?? null } as NativeBonfireSnapshot['identity'],
    restAccountHandle: keptNative.account, posts: keptNative.posts, notices: [],
    homeEndCursor: null, homeHasNextPage: false, notificationEndCursor: null, notificationHasNextPage: false,
  } : freshNative && nativeView ? { ...freshNative, posts: nativeView.posts } : freshNative;
  const nativeUnchecked = nativeView?.unchecked ?? 0;
  useEffect(() => {
    if (!active || !nativeUnchecked || nativeChecks >= VERIFY_PAGES || !nativeQuery.hasNextPage || nativeQuery.isFetching || nativeQuery.isFetchNextPageError) return;
    setNativeChecks(c => c + 1);
    void nativeQuery.fetchNextPage();
  }, [active, nativeUnchecked, nativeChecks, nativeQuery.hasNextPage, nativeQuery.isFetching, nativeQuery.isFetchNextPageError]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    signedIn: !!id,
    /** The Atlas account Home belongs to (positions and markers are kept under it). */
    userId: id,
    loading: !!id && active && !restoredHome && (q.isPending || (!safeHome && q.isFetching)),
    offline: q.fetchStatus==='paused' && !safeHome && !restoredHome,
    data: safeHome ?? restoredHome,
    /** When the first page was fetched (or, for a kept copy, when it was kept). */
    updatedAt: safeHome ? q.dataUpdatedAt : restored ? restoredAt : 0,
    native,
    /** Home kept on this device (REST), shown and checked by useHomeTimeline; null once dropped. */
    restored: restored?.source === 'rest' ? restored : null,
    /** Native: Fedizen's posts newer than the kept copy, waiting behind "N new posts". */
    restoredHeld: nativeView?.held ?? [],
    restoredGap: !!nativeView?.gap,
    /** Native kept posts Fedizen hasn't answered for yet: shown, but not kept on the device again. */
    restoredUnchecked: nativeView?.uncheckedIds ?? (keptNative && !freshNative ? keptNative.posts.map(p => p.id) : []),
    /** Stop showing the kept copy (the person asked for what's new). */
    dropRestored,
    /** Reads native Home again from its first page (after new posts were found). */
    refreshNative: () => (shouldRequestNativeBonfireHome(!!id, safeHome) ? nativeQuery.refetch().then(() => undefined) : Promise.resolve()),
    loadingMoreNative: nativeQuery.isFetchingNextPage,
    hasMoreNative: nativeQuery.hasNextPage,
    moreNativeError: nativeQuery.isFetchNextPageError,
    loadMoreNative: () => {
      if (id && shouldRequestNativeBonfireHome(true, safeHome) && nativeQuery.hasNextPage && !nativeQuery.isFetching) {
        void nativeQuery.fetchNextPage();
      }
    },
    nativeQueryError: nativeQuery.isError,
    // Only expose a message to the account which initiated the operation.
    error: actionError && actionError.userId === id ? actionError.message : null,
    actionBusy,
    embedded,
    queryError: q.isError,
    retry: () => { if(!active)return;void q.refetch({cancelRefetch:false}); if (shouldRequestNativeBonfireHome(!!id, safeHome)) void nativeQuery.refetch({cancelRefetch:false}); },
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
        // A disconnect can withdraw ONLY the consent freshly observed by
        // this mounted Home. Cached/stale observers cannot authorize an old
        // tab to revoke a newly reconsented owner (even with same bearer).
        const expectedConsentGeneration = safeHome?.consentGeneration;
        if (!expectedConsentGeneration) throw new Error('Consent version unavailable');
        await drop({ data: { expectedAtlasUserId: id, expectedConsentGeneration } });
        // Do not depend on the optional live stream or wait for other feeds.
        await withdrawDiscoveryGrant(qc, id);
        // Cancel old user-bound reads before dropping their private responses;
        // an in-flight GET must not repopulate the cache after disconnect.
        // For You and pinned circles hold the same account's private posts; their views fall back to "Connect
        // Fedizen" when they read again.
        const personal = [['fedizen-foryou', id], ['fedizen-circle-feed', id], ['fedizen-tag-feed', id], ['fedizen-followed-tags', id], ['fedizen-hidden-accounts', id], ['fedizen-my-activity', id], ['fedizen-my-groups', id], ['fedizen-my-profile', id], ['fedizen-relay-follows', id], ['fedizen-signin-portrait', id]] as const;
        await Promise.all([
          qc.cancelQueries({ queryKey: key, exact: true }),
          qc.cancelQueries({ queryKey: ['fedizen-viewer', id], exact: true }),
          qc.cancelQueries({ queryKey: ['fedizen-status', id], exact: true }),
          qc.cancelQueries({ queryKey: nativeKey, exact: true }),
          ...personal.map(k => qc.cancelQueries({ queryKey: k })),
        ]);
        // A stale verified avatar/handle must not survive disconnect.
        qc.setQueryData(['fedizen-viewer', id], { connected: false, viewer: null });
        qc.setQueryData(['fedizen-status', id], { connected: false, handle: null, canWrite: false, nativeReadEnabled: false });
        qc.removeQueries({ queryKey: nativeKey, exact: true });
        for (const k of personal) qc.removeQueries({ queryKey: k });
        const disconnected: FedizenHome = {
          connected: false, accountHandle: null, posts: [], notices: [],
        };
        qc.setQueryData(key, disconnected);
        setRestored(null);
        clearHomeCache(id); clearKeptFeeds(id);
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
  return { data: q.data, loading: !!user && enabled && q.isPending, offline:enabled&&q.fetchStatus==='paused', queryError: q.isError, retry: () => { if(enabled)void q.refetch({cancelRefetch:false}); } };
}
