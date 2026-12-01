import type { KeptFeed } from '@/lib/kept-feeds';
import { DEVICE_FEED_FRESH_MS, deviceCacheEpoch, readDeviceCacheFence, writeDeviceFeed } from '@/lib/device-feed-cache';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useQueries, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getCircleFeed, getFedizenLocal, getFedizenTagFeed, getFollowedTags, getForYou, type FedizenHome, type ForYouCursors } from '@/lib/fedizen.functions';
import { useOlderPages } from './useOlderPages';
import type { NativeBonfireSnapshot } from '@/lib/bonfire-private.functions';
import { mergeNativeBonfirePages, selectBonfireHome } from '@/lib/bonfire-native-presentation';
import { getFedizenPublic, getRecentArticles, type RecentArticlesResult } from '@/lib/bonfire.functions';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { followedTagsIn } from '@/lib/hashtags';
import { BASE_FEEDS, circleFeed, hasNew, markFeedSeen, newestOf, useFeedsSeen, usePinnedCircles, type FeedKind, type ForYouReason } from '@/lib/feed-types';
import { useAtlasAuth } from './AuthState';
import { useDeviceFeedReady } from './useDeviceFeedCache';
import { localPageDigest } from '@/lib/server-authoritative-local-sync';
import { evictRefusedOwnerRead } from '@/lib/device-cache-policy';

/** For You, read through the person's Fedizen connection. */
export function useForYou(enabled: boolean) {
  const { user } = useAtlasAuth();
  const read = useServerFn(getForYou);
  const qc = useQueryClient();
  const id = user?.id;
  const device = useDeviceFeedReady(id, 'foryou');
  const lastServerResult = useRef<unknown>(null);
  const q = useQuery({
    queryKey: ['fedizen-foryou', id],
    queryFn: async () => { if (!id) throw new Error('Atlas user is not signed in.');
      const epoch = deviceCacheEpoch(id);
      const response = await evictRefusedOwnerRead(qc, id, epoch, 'fedizen-foryou',
        await read({ data: { expectedAtlasUserId: id } }));
      lastServerResult.current = response;
      return response;
    },
    enabled: !!id && enabled && device.ready,
    // The device write witness must be the actual successful server return,
    // not a prior object reused by TanStack structural equality.
    structuralSharing: false,
    staleTime: q => (q.state.data?.error ? 0 : DEVICE_FEED_FRESH_MS),
    // A restored first page cannot fetch its older cursor while marked kept. Revalidate at expiry
    // even if the reader stays on this tab without focusing/remounting it.
    refetchInterval: q => (q.state.data as { kept?: boolean } | undefined)?.kept
      ? Math.max(1_000, q.state.dataUpdatedAt + DEVICE_FEED_FRESH_MS - Date.now()) : false,
  });
  useKeep(id, 'foryou', device.ownerHandle, device.grantGeneration, device.fenceVersion,
    q.data, q.dataUpdatedAt,
    lastServerResult.current);
  // A disabled TanStack query can still expose its PREVIOUS cached data.
  // Never render it while the new Fedizen identity is unresolved. A failed
  // status lookup permits only this mount's fresh server-authorized answer.
  const visible = device.ready &&
    (!!device.ownerHandle || (!!q.data && q.data === lastServerResult.current));
  return visible ? q : { ...q, data: undefined, isLoading: !!id && enabled && !q.isError };
}

/** Keeps a feed's first page on this device once it came back whole (not a copy read back, not an error). */
function useKeep(id: string | undefined, feed: KeptFeed, ownerHandle: string | null,
  grantGeneration: string | null, fenceVersion: number | null,
  data: { error?: unknown; kept?: true; posts?: unknown[] } | undefined,
  updatedAt: number, lastServerResult: unknown) {
  useEffect(() => {
    if (!id || !ownerHandle || !grantGeneration || fenceVersion === null ||
      !data || data !== lastServerResult ||
      data.error || data.kept || !data.posts?.length || !updatedAt) return;
    const complete = { ...data, posts: data.posts };
    const generation = deviceCacheEpoch(id);
    const t = setTimeout(() => {
      void writeDeviceFeed(id, feed, ownerHandle, grantGeneration, complete, updatedAt, generation, fenceVersion);
    }, 800);
    return () => clearTimeout(t);
  }, [id, feed, ownerHandle, grantGeneration, fenceVersion, data, updatedAt, lastServerResult]);
}

/** The hashtags the person follows (lowercase), as a set for marking posts. Empty when signed out or not connected. */
export function useFollowedTags(): ReadonlySet<string> {
  const { user } = useAtlasAuth();
  const read = useServerFn(getFollowedTags);
  const qc = useQueryClient();
  const id = user?.id;
  const q = useQuery({
    queryKey: ['fedizen-followed-tags', id],
    queryFn: async () => {
      const owner = id!;
      const epoch = deviceCacheEpoch(owner);
      return evictRefusedOwnerRead(qc, owner, epoch, 'fedizen-followed-tags',
        await read({ data: { expectedAtlasUserId: owner } }));
    },
    enabled: !!id, staleTime: q => (q.state.data?.error ? 0 : 5 * 60_000),
    select: d => new Set(d.tags),
  });
  return q.data ?? EMPTY_TAGS;
}
const EMPTY_TAGS: ReadonlySet<string> = new Set();
const NO_VARIANTS: Readonly<Record<string, string>> = {};

/** Other spellings Atlas follows behind a followed hashtag (spelling → the hashtag followed: #ps5pro → ps5). */
export function useTagVariants(): Readonly<Record<string, string>> {
  const { user } = useAtlasAuth();
  const read = useServerFn(getFollowedTags);
  const qc = useQueryClient();
  const id = user?.id;
  const q = useQuery({
    queryKey: ['fedizen-followed-tags', id],
    queryFn: async () => {
      const owner = id!;
      const epoch = deviceCacheEpoch(owner);
      return evictRefusedOwnerRead(qc, owner, epoch, 'fedizen-followed-tags',
        await read({ data: { expectedAtlasUserId: owner } }));
    },
    enabled: !!id, staleTime: q => (q.state.data?.error ? 0 : 5 * 60_000),
    select: d => d.variants ?? NO_VARIANTS,
  });
  return q.data ?? NO_VARIANTS;
}

/**
 * The hashtags a card names in its tag line: those its text uses that you follow (an other spelling of one reads as
 * the one you follow), the hashtag whose FediBuzz relay brought it in, and any For You found it by.
 */
export function tagLineFor(p: Pick<FedizenPost, 'paragraphs' | 'relayed'>, followed: ReadonlySet<string>, variants: Readonly<Record<string, string>>, reasons?: ForYouReason[]): string[] {
  const watched = Object.keys(variants).length ? new Set([...followed, ...Object.keys(variants)]) : followed;
  const inText = followedTagsIn(p.paragraphs, watched).map(t => variants[t] ?? t);
  const relayed = p.relayed?.kind === 'tag' ? [variants[p.relayed.value] ?? p.relayed.value] : [];
  const fromReasons = (reasons ?? []).flatMap(r => (r.kind === 'tag' ? [r.tag.toLowerCase()] : []));
  return [...new Set([...inText, ...relayed, ...fromReasons])];
}
export function useTagLine(p: Pick<FedizenPost, 'paragraphs' | 'relayed'>, reasons?: ForYouReason[]): string[] {
  return tagLineFor(p, useFollowedTags(), useTagVariants(), reasons);
}

/** A hashtag's feed through the person's Fedizen connection (only posts they may see). */
export function useTagFeed(tag: string | null) {
  const { user } = useAtlasAuth();
  const read = useServerFn(getFedizenTagFeed);
  const qc = useQueryClient();
  const id = user?.id;
  return useQuery({
    queryKey: ['fedizen-tag-feed', id, tag],
    queryFn: async () => {
      const owner = id!;
      const epoch = deviceCacheEpoch(owner);
      return evictRefusedOwnerRead(qc, owner, epoch, 'fedizen-tag-feed:' + tag,
        await read({ data: { expectedAtlasUserId: owner, tag: tag! } }));
    },
    // A feed is fresh for a minute; a failure isn't, so reopening the tag (or remounting) asks Fedizen again.
    enabled: !!id && !!tag, staleTime: q => (q.state.data?.error ? 0 : 60_000),
  });
}

/** A pinned circle's feed. */
export function useCircleFeed(circleId: string | null) {
  const { user } = useAtlasAuth();
  const read = useServerFn(getCircleFeed);
  const qc = useQueryClient();
  const id = user?.id;
  return useQuery({
    queryKey: ['fedizen-circle-feed', id, circleId],
    queryFn: async () => {
      if (!id || !circleId) throw new Error('Nothing to read.');
      const epoch = deviceCacheEpoch(id);
      return evictRefusedOwnerRead(qc, id, epoch, 'fedizen-circle-feed:' + circleId,
        await read({ data: { expectedAtlasUserId: id, id: circleId } }));
    },
    enabled: !!id && !!circleId, staleTime: 60_000,
  });
}

export const FEED_PROBLEM = {
  'not-connected': 'Connect your Fedizen account to see this feed.',
  'needs-permission': 'Reconnect Fedizen so Atlas can read this feed.',
  expired: 'Fedizen ended Atlas’s access. Connect again to keep reading.',
  unavailable: 'Fedizen couldn’t send this feed right now.',
  'authorization-unverified': 'Atlas couldn’t verify your current Fedizen access. Earlier cached posts have been hidden. Retry shortly.',
  'not-found': 'This circle no longer exists on Fedizen.',
  'rate-limited': 'Fedizen asked Atlas to slow down for a moment. This feed will try again shortly.',
} as const;

const onVisibility = (l: () => void) => { document.addEventListener('visibilitychange', l); return () => document.removeEventListener('visibilitychange', l); };

export type FeedTab = { id: FeedKind; label: string; hint?: string; circle?: boolean; isNew: boolean };

/**
 * The Feeds tabs — Following, For You, Articles, Local, then pinned circles — each with a dot when it has posts newer
 * than the person last saw there (as Particle marks its topics). Inactive tabs subscribe to existing cached
 * query results without initiating a remote fetch. The selected feed still loads normally.
 */
/**
 * `active` is null until the view has restored the feed it was on, so the default tab isn't counted as seen.
 * `nativeFollowing`: Following shows Bonfire's native home when that read is verified (desktop does, via
 * selectBonfireHome); its dot then follows the same posts. It only observes the native query, never starts it.
 */
export function useFeedTabs(active: FeedKind | null, { nativeFollowing = false }: { nativeFollowing?: boolean } = {}): FeedTab[] {
  const { user } = useAtlasAuth();
  const uid = user?.id;
  const circle = useServerFn(getCircleFeed);
  const pinned = usePinnedCircles(uid);
  const seen = useFeedsSeen(uid);
  // This controller only observes each feed's existing query; the selected view owns network reads.
  // In particular, do not independently refetch Home with a 60s staleTime: its view has its own live checks.
  const following = useQuery<FedizenHome>({ queryKey: ['fedizen-home', uid], enabled: false });
  const native = useQuery<InfiniteData<NativeBonfireSnapshot>>({ queryKey: ['bonfire-native-home', uid], enabled: false });
  const followingPosts = following.data
    ? (nativeFollowing ? selectBonfireHome(following.data, mergeNativeBonfirePages(following.data, native.data?.pages)).posts : following.data.posts)
    : undefined;
  const forYou = useQuery<{ posts: FedizenPost[] }>({ queryKey: ['fedizen-foryou', uid], enabled: false });
  const articles = useQuery({ queryKey: ['bonfire-articles'], queryFn: () => getRecentArticles(), enabled: false, staleTime: 5 * 60_000 });
  // The Articles tab shows its own paged query (useArticles): once it has loaded, the dot follows what that tab shows,
  // so a newer preview never marks unseen articles as seen. This only observes the query the view starts.
  const articlesFeed = useQuery<InfiniteData<RecentArticlesResult>>({ queryKey: ['bonfire-articles', 'feed'], enabled: false });
  const shownArticles = articlesFeed.data?.pages[0] && !articlesFeed.data.pages[0].error ? articlesFeed.data.pages[0].articles : articles.data?.articles;
  const local = useQuery({ queryKey: ['fedizen-public'], queryFn: () => getFedizenPublic(), enabled: false, staleTime: 60_000 });
  // Connected, Local shows Fedizen's local timeline read through the person's account (useLocalFeed): its dot follows
  // that. This only observes the query the view starts.
  const localMine = useQuery<{ posts: FedizenPost[]; error?: unknown }>({ queryKey: ['fedizen-local', uid], enabled: false });
  const localPosts = localMine.data && !localMine.data.error ? localMine.data.posts : local.data?.posts;
  const circles = useQueries({ queries: pinned.map(c => ({
    queryKey: ['fedizen-circle-feed', uid, c.id],
    queryFn: () => { if (!uid) throw new Error('Nothing to read.'); return circle({ data: { expectedAtlasUserId: uid, id: c.id } }); },
    enabled: false, staleTime: 60_000,
  })) });
  const newest: Record<string, string | undefined> = {
    following: newestOf(followingPosts), foryou: newestOf(forYou.data?.posts),
    articles: newestOf(shownArticles), local: newestOf(localPosts),
    ...Object.fromEntries(pinned.map((c, i) => [circleFeed(c.id), newestOf(circles[i]?.data?.posts)])),
  };
  const key = JSON.stringify(newest);
  // A feed in a background browser tab isn't being read either.
  const pageVisible = useSyncExternalStore(onVisibility, () => document.visibilityState === 'visible', () => false);
  const reading = pageVisible ? active : null;
  useEffect(() => {
    if (!uid) return;
    for (const [feed, n] of Object.entries(newest)) if (n && ((reading && feed === reading) || !seen[feed])) markFeedSeen(uid, feed as FeedKind, n);
  }, [uid, reading, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return [
    ...BASE_FEEDS.map(f => ({ ...f, isNew: !!uid && f.id !== active && hasNew(seen[f.id], newest[f.id]) })),
    ...pinned.map(c => ({ id: circleFeed(c.id), label: c.title, circle: true, isNew: !!uid && circleFeed(c.id) !== active && hasNew(seen[circleFeed(c.id)], newest[circleFeed(c.id)]) })),
  ];
}

/* ── Older pages, below each feed's first ─────────────────────────────────────────────────────── */

/** For You further down: the next pages of Home and of the followed hashtags it drew from. */
export function useForYouOlder(d: { posts: FedizenPost[]; next?: ForYouCursors; error?: unknown } | undefined) {
  const { user } = useAtlasAuth();
  const read = useServerFn(getForYou);
  const id = user?.id;
  const qc = useQueryClient();
  return useOlderPages(['fedizen-foryou', id], d?.posts ?? EMPTY, d?.next, async (older: ForYouCursors) => {
    const owner = id!;
    const epoch = deviceCacheEpoch(owner);
    return evictRefusedOwnerRead(qc, owner, epoch, 'fedizen-foryou:older',
      await read({ data: { expectedAtlasUserId: owner, older } }));
  }, !!id && !!d && !d.error && !(d as { kept?: true }).kept);
}

/** A hashtag's feed further down. */
export function useTagFeedOlder(tag: string | null, d: { posts: FedizenPost[]; next?: string; error?: unknown } | undefined) {
  const { user } = useAtlasAuth();
  const read = useServerFn(getFedizenTagFeed);
  const id = user?.id;
  const qc = useQueryClient();
  return useOlderPages(['fedizen-tag-feed', id, tag], d?.posts ?? EMPTY, d?.next, async (max: string) => {
    const owner = id!;
    const epoch = deviceCacheEpoch(owner);
    return evictRefusedOwnerRead(qc, owner, epoch, 'fedizen-tag-feed:older:' + tag,
      await read({ data: { expectedAtlasUserId: owner, tag: tag!, max } }));
  }, !!id && !!tag && !!d && !d.error);
}

/** A pinned circle's feed further down. */
export function useCircleFeedOlder(circleId: string | null, d: { posts: FedizenPost[]; next?: string; error?: unknown } | undefined) {
  const { user } = useAtlasAuth();
  const read = useServerFn(getCircleFeed);
  const qc = useQueryClient();
  const id = user?.id;
  return useOlderPages(['fedizen-circle-feed', id, circleId], d?.posts ?? EMPTY, d?.next, async (max: string) => {
    const owner = id!;
    const epoch = deviceCacheEpoch(owner);
    const page = await read({ data: { expectedAtlasUserId: owner, id: circleId!, max } });
    return evictRefusedOwnerRead(qc, owner, epoch, 'fedizen-circle-feed:older:' + circleId, page);
  }, !!id && !!circleId && !!d && !d.error);
}

/**
 * Local as the person reads it through their Fedizen connection (each post can be acted on), with older pages. Signed
 * out or not connected (`error`), views show the public feed instead.
 */
export function useLocalFeed() {
  const { user } = useAtlasAuth();
  const read = useServerFn(getFedizenLocal);
  const qc = useQueryClient();
  const id = user?.id;
  const device = useDeviceFeedReady(id, 'local');
  const lastServerResult = useRef<unknown>(null);
  const q = useQuery({
    queryKey: ['fedizen-local', id],
    queryFn: async () => {
      if (!id) throw new Error('Atlas user is not signed in.');
      const queryKey = ['fedizen-local', id];
      const epoch = deviceCacheEpoch(id);
      // The last IndexedDB page is provisional, not placed in the renderable
      // React Query cache. Local only can propose its exact digest; the server
      // MUST fetch a fresh provider page before acknowledging a match.
      const saved = device.candidate?.data as
        | { posts: FedizenPost[]; next?: string; kept: true; error?: unknown }
        | undefined;
      const previousVisible = qc.getQueryData(queryKey);
      // Only a database-grant-verified, persisted PUBLIC first page may be
      // proposed. Neither a stale in-memory response nor a client-provided
      // digest can bypass Fedizen: the server independently fetches the page.
      const digest = device.status?.conditionalLocalEnabled && device.grantGeneration &&
        device.fenceVersion !== null && saved?.kept === true
        ? await localPageDigest(saved) : null;
      const cached = digest && device.grantGeneration && epoch === deviceCacheEpoch(id)
        ? { digest, generation: device.grantGeneration } : null;
      const response = await read({ data: {
        expectedAtlasUserId: id, ...(cached ? { cached } : {}),
      } });
      if (!response.unchanged) {
        // First-page Local is also a private Query producer; a denied
        // provider grant must evict older retained cards immediately.
        await evictRefusedOwnerRead(qc, id, epoch, 'fedizen-local', response);
      }
      if (response.unchanged) {
        const current = qc.getQueryData(queryKey);
        // An asynchronous moderation change, reconnect or other query may
        // replace data while Fedizen reads. A suspended tab can miss the
        // broadcast, so independently recheck the durable IndexedDB fence
        // AFTER the provider response, not just the JS process epoch.
        const fence = await readDeviceCacheFence(id);
        if (!cached || !saved || current !== previousVisible ||
            epoch !== deviceCacheEpoch(id) || device.fenceVersion === null ||
            fence !== device.fenceVersion ||
            (await localPageDigest(saved)) !== cached.digest) {
          throw new Error('Verified Local snapshot changed during refresh.');
        }
        const { kept: _restorationMarker, ...fresh } = saved;
        // A provider-confirmed unchanged snapshot still repopulates bodies.
        // Record that only AFTER the durable disk fence and digest match.
        await evictRefusedOwnerRead(qc, id, epoch, 'fedizen-local', fresh);
        lastServerResult.current = fresh;
        return fresh;
      }
      lastServerResult.current = response;
      return response;
    },
    enabled: !!id && device.ready,
    structuralSharing: false,
    staleTime: q => (q.state.data?.error ? 0 : DEVICE_FEED_FRESH_MS),
    refetchInterval: q => (q.state.data as { kept?: boolean } | undefined)?.kept
      ? Math.max(1_000, q.state.dataUpdatedAt + DEVICE_FEED_FRESH_MS - Date.now()) : false,
  });
  useKeep(id, 'local', device.ownerHandle, device.grantGeneration, device.fenceVersion,
    q.data, q.dataUpdatedAt,
    lastServerResult.current);
  const visible = device.ready &&
    (!!device.ownerHandle || (!!q.data && q.data === lastServerResult.current));
  const safe = visible ? q : { ...q, data: undefined, isLoading: !!id && !q.isError };
  const older = useOlderPages(['fedizen-local', id], safe.data?.posts ?? EMPTY, safe.data?.next, async (max: string) => {
    const owner = id!;
    const epoch = deviceCacheEpoch(owner);
    const page = await read({ data: { expectedAtlasUserId: owner, max } });
    return evictRefusedOwnerRead(qc, owner, epoch, 'fedizen-local:older', page);
  }, !!id && !!safe.data && !safe.data.error && !(safe.data as { kept?: true }).kept);
  return { q: safe, older, connected: !!id && !!safe.data && !safe.data.error };
}
const EMPTY: FedizenPost[] = [];
