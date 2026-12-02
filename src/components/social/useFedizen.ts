import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { useEffect, useRef, useState } from 'react';
import { clearKeptFeeds } from '@/lib/kept-feeds';
import { clearHomeCache } from '@/lib/home-timeline';
import { useAtlasAuth } from './AuthState';
import { disconnectFedizen, getFedizenHome, getFedizenMessages, startFedizenConnect, type FedizenHome } from '@/lib/fedizen.functions';
import { getNativeBonfireSnapshot, getNativeBonfireHomeContinuation, getNativeHomeDetails } from '@/lib/bonfire-private.functions';
import { mergeNativeBonfirePages, nativeCardsToRead, nextNativeHomeCursor, withNativeDetails, nativeDetailsQueryKey, reconcileNativeContinuationStatus, shouldRequestNativeBonfireHome } from '@/lib/bonfire-native-presentation';
import { isEmbeddedPreview } from '@/lib/bonfire-auth';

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
  const id = user?.id;
  const key = ['fedizen-home', id] as const;
  // #344: an on-device Home snapshot has no provider-certified visibility,
  // deletion, audience or moderation revision. Do NOT hydrate or rewrite
  // personalized posts from localStorage before an authorized provider read.
  // Remove any old disk snapshots when this account mounts.
  useEffect(() => {
    if (id) { clearHomeCache(id); clearKeptFeeds(id); }
  }, [id]);
  const q = useQuery({
    queryKey: key,
    queryFn: () => {
      if (!id) throw new Error('Atlas user is not signed in.');
      return home({ data: { expectedAtlasUserId: id } });
    },
    enabled: !!id,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });
  // React Query may contain an earlier successful result from another
  // mounted feed observer. Never render its bodies while the current owner
  // is still awaiting the fresh provider read (#344).
  // TanStack Query's observer tracks a fetch after this component mounted;
  // unlike Date.now() comparisons it cannot be bypassed by clock skew or a
  // future-dated SSR/previous-owner cache timestamp.
  const safeHome = q.isFetchedAfterMount && q.isSuccess ? q.data : undefined;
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
    enabled: shouldRequestNativeBonfireHome(!!id, safeHome),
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
    enabled: !!id && toRead.length > 0 && !!safeHome,
    // A prior enrichment from GraphQL/REST may have become invisible after
    // an external edit, delete, circle/membership or moderator action.
    staleTime: 0, gcTime: 0, refetchOnMount: 'always',
    retry: false,
    refetchOnWindowFocus: false,
  });
  const verifiedDetails = details.isFetchedAfterMount && details.isSuccess
    ? details.data : undefined;
  const embedded = typeof window !== 'undefined' && isEmbeddedPreview();

  return {
    signedIn: !!id,
    /** The Atlas account Home belongs to (positions and markers are kept under it). */
    userId: id,
    loading: !!id && (q.isLoading || (!safeHome && q.isFetching)),
    data: safeHome,
    /** When the first page was fetched (or saved on this device, when Home opened on that). */
    updatedAt: q.dataUpdatedAt,
    native: verifiedDetails && verifiedDetails.status !== 'available' && verifiedDetails.status !== 'unavailable'
      ? undefined : withNativeDetails(merged, verifiedDetails?.posts, verifiedDetails?.deniedStatusIds),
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
    retry: () => { void q.refetch(); if (shouldRequestNativeBonfireHome(!!id, safeHome)) void nativeQuery.refetch(); },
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
