import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getFedizenThread } from '@/lib/fedizen.functions';
import { getOriginReplies } from '@/lib/origin-replies.functions';
import { originOf, repliesFedizenLacks } from '@/lib/origin-replies';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { buildThread, type ReplySort } from '@/lib/thread';
import { nextReadIn, reconcile, touches, withDeleted, type ThreadData } from '@/lib/thread-live';
import { useAtlasAuth } from './AuthState';
import { getFedizenStatus } from '@/lib/fedizen.functions';
import { fullAcct } from '@/lib/fedizen-feed';
import { LIVE_NOTICE_EVENT, LIVE_POST_EVENT } from './LiveUpdates';
import { deletedPosts } from './useOwnPosts';
import { deviceCacheEpoch, subscribeDeviceCacheEpoch } from '@/lib/device-feed-cache';
import { selectThreadFrame, mayDisplayOriginReplies } from '@/lib/thread-render-authority';
import { evictRefusedOwnerRead } from '@/lib/device-cache-policy';

const SORT_KEY = 'atlas.thread.sort';
function savedSort(): ReplySort {
  try { const v = localStorage.getItem(SORT_KEY); return v === 'newest' || v === 'top' ? v : 'oldest'; } catch { return 'oldest'; }
}

// While a conversation is open and on screen it's read again every CHECK_MS (thread-live.ts): Fedizen's live stream
// only carries posts that land in the reader's Home and their notifications, not a stranger's reply in someone else's
// thread. A read that didn't come back whole is tried again after 4 s and 12 s first (nextReadIn).
/** Live events in a burst lead to one read. */
const SETTLE_MS = 800;

const key = (p: FedizenPost) => p.statusId ?? p.id;

/**
 * A post's conversation from Fedizen, arranged; render post bodies only after the provider replies. Kept
 * up to date while open (thread-live.ts): read again on a live post or notification that may belong to it, every
 * 45 s while visible, on returning to the tab and on reconnecting. Edits, deletions and new replies show in place at
 * once; `arrived` says which posts were added while open, and when (the page keeps the reader's place and marks them).
 */
export function useThread(statusId: string | null, _seed?: FedizenPost) {
  const { user } = useAtlasAuth();
  const id = user?.id;
  const qc = useQueryClient();
  const activeUser = useRef(id);
  activeUser.current = id;
  // Unique per viewer mount: a remounted reader must not render a previously
  // cached query body even for the same account and status id.
  const [readerId] = useState(() => crypto.randomUUID());
  const subscribeEpoch = useCallback((callback: () => void) =>
    subscribeDeviceCacheEpoch(id ?? '', callback), [id]);
  const readEpoch = useCallback(() => id ? deviceCacheEpoch(id) : 0, [id]);
  const cacheEpoch = useSyncExternalStore(subscribeEpoch, readEpoch, () => 0);
  const read = useServerFn(getFedizenThread);
  const originFn = useServerFn(getOriginReplies);
  const statusFn = useServerFn(getFedizenStatus);
  // Same query as the rest of Atlas reads the connection with (useIsMe).
  const status = useQuery({ queryKey: ['fedizen-status', user?.id], queryFn: () => statusFn(), enabled: !!user, staleTime: 60_000 });
  // Reads in a row that didn't come back whole (Fedizen slow or refusing), for the retry pace.
  const failures = useRef(0);
  // Until this conversation has been read whole once, a read is what the reader is waiting on (the server lets it use
  // more of Atlas's minute with Fedizen); after that, reads only check for what's new. Trying again by hand is waiting too.
  const opened = useRef(false);
  const retryIn = useRef<number | undefined>(undefined);
  const q = useQuery({
    queryKey: ['fedizen-thread', id, statusId, readerId, cacheEpoch],
    queryFn: async () => {
      const dispatchedEpoch = id ? deviceCacheEpoch(id) : -1;
      try {
        const r = await read({ data: { expectedAtlasUserId: id!, statusId: statusId!, ...(opened.current ? { refresh: true } : {}) } });
        if (activeUser.current !== id || (id && deviceCacheEpoch(id) !== dispatchedEpoch))
          throw new Error('Atlas conversation authorization changed while reading.');
        // A newly authorized root or replies can repopulate sensitive owner
        // caches after an unrelated 403. Publish through the same source latch
        // used by Home, Local, Search and Activity, before React Query retains
        // any bodies. This also evicts old owner pages on a grant denial.
        await evictRefusedOwnerRead(qc, id!, dispatchedEpoch,
          'fedizen-thread:' + statusId, {
            error: r.error,
            posts: [...(r.post ? [r.post] : []), ...r.ancestors, ...r.descendants],
          });
        failures.current = r.error && r.error !== 'not-found' ? failures.current + 1 : 0;
        retryIn.current = r.retryInMs;
        if (!r.error) opened.current = true;
        return r;
      } catch (e) { failures.current += 1; throw e; }
    },
    enabled: !!id && !!statusId,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchInterval: () => nextReadIn(failures.current, retryIn.current),
  });
  const [sort, setSortState] = useState<ReplySort>(savedSort);
  const setSort = (s: ReplySort) => { setSortState(s); try { localStorage.setItem(SORT_KEY, s); } catch { /* per-device convenience only */ } };
  const me = fullAcct(status.data?.handle)?.toLowerCase();
  const isMe = useCallback((p: FedizenPost) => !!me && fullAcct(p.acct ?? p.handle)?.toLowerCase() === me, [me]);
  const deleted = useSyncExternalStore(deletedPosts.subscribe, deletedPosts.snapshot, deletedPosts.snapshot);

  // What the reader is looking at, reconciled with each read of Fedizen.
  type View = { id: string; ownerId: string; epoch: number; readerId: string;
    // Exact provider result which authorized this rendered conversation.
    // Query updates land BEFORE useEffect can reconcile state: never show
    // previous replies against a newer provider response during that interval.
    source: NonNullable<typeof q.data>;
    data: ThreadData; arrived: ReadonlyMap<string, number> };
  const [view, setView] = useState<View | null>(null);
  useEffect(() => { failures.current = 0; opened.current = false; retryIn.current = undefined; },
    [id, statusId, cacheEpoch, readerId]);
  useEffect(() => {
    const live = q.data;
    if (!id || !statusId) return;
    // On a failed root read, no previous body is still certified; hide it
    // rather than letting a stale view or cached tapped-post seed resurface.
    if (!live?.post) { setView(null); return; }
    const data: ThreadData = { post: live.post, ancestors: live.ancestors, descendants: live.descendants };
    setView(v => {
      if (!v || v.id !== statusId || v.ownerId !== id || v.epoch !== cacheEpoch ||
          v.readerId !== readerId || live.error) {
        // A partial context response permits only its fresh root status, not
        // replies retained from a previous full provider read.
        return { id: statusId, ownerId: id, epoch: cacheEpoch, readerId, source: live, data, arrived: new Map() };
      }
      const r = reconcile(v.data, data, { deleted, complete: true });
      if (!r.added.length) return { ...v, source: live, data: r.shown };
      const arrived = new Map(v.arrived);
      const at = Date.now();
      r.added.forEach(p => arrived.set(key(p), at));
      return { ...v, source: live, data: r.shown, arrived };
    });
  }, [q.data, id, statusId, cacheEpoch, readerId]); // eslint-disable-line react-hooks/exhaustive-deps
  // A post deleted while open becomes its placeholder at once.
  useEffect(() => {
    setView(v => {
      if (!v) return v;
      let data = v.data;
      for (const d of deleted) data = withDeleted(data, d);
      return { ...v, data };
    });
  }, [deleted]);

  // Live events that may concern this conversation: read it again, once per burst.
  const viewRef = useRef(view);
  viewRef.current = view;
  const refetch = q.refetch;
  useEffect(() => {
    if (!statusId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { clearTimeout(timer); timer = setTimeout(() => void refetch(), SETTLE_MS); };
    const onPost = (e: Event) => {
      const p = (e as CustomEvent<{ post?: FedizenPost }>).detail?.post;
      if (p && viewRef.current && touches(viewRef.current.data, p)) soon();
    };
    window.addEventListener(LIVE_POST_EVENT, onPost);
    window.addEventListener(LIVE_NOTICE_EVENT, soon);
    return () => { clearTimeout(timer); window.removeEventListener(LIVE_POST_EVENT, onPost); window.removeEventListener(LIVE_NOTICE_EVENT, soon); };
  }, [statusId, refetch]);

  const current = useMemo(() => selectThreadFrame(view, {
    ownerId: id, statusId, epoch: cacheEpoch, readerId, data: q.data,
    isError: q.isError, deleted, arrivalAt: q.dataUpdatedAt,
  }), [view, id, statusId, cacheEpoch, readerId, q.data, q.isError, deleted]);
  // No tapped-post seed, cross-feed cache search or retained thread can
  // authorize a status before the current Fedizen reader has answered.
  const focus = current?.data.post;
  // Replies on the post's own server that Fedizen hasn't received (origin-replies.ts), read-only. Added when the thread
  // is built, never into what Fedizen sent, so a later read of Fedizen can't take them for deleted posts.
  const origin = originOf(current?.data.post.url ?? focus?.url);
  const fromOrigin = useQuery({
    // Per reader: their blocks and mutes are applied on the server.
    queryKey: ['origin-replies', id, cacheEpoch, readerId, origin?.host, origin?.id],
    queryFn: async () => {
      const owner = id!;
      const epoch = deviceCacheEpoch(owner);
      const response = await originFn({
        data: { expectedAtlasUserId: owner, url: (current?.data.post.url ?? focus?.url)! },
      });
      // Replies on the origin server are public, but this list has already
      // passed the viewer's private moderation and relationship rules.
      await evictRefusedOwnerRead(qc, owner, epoch,
        'origin-replies:' + origin!.host + ':' + origin!.id,
        { error: undefined, posts: response.replies });
      return response;
    },
    // Read once a conversation opens and every 5 minutes while it's on screen (not while the tab is hidden, not on
    // every focus): each read checks the reply authors with Fedizen, and that load counts toward its rate limit.
    enabled: !!id && !!origin && origin.host !== 'fedizen.net' && !!current &&
      !q.data?.error, staleTime: 0, retry: false, refetchOnWindowFocus: true,
    refetchInterval: 5 * 60_000, refetchIntervalInBackground: false,
  });
  const originExtra = useMemo(() => (origin && current &&
    mayDisplayOriginReplies(q.data, { isError: fromOrigin.isError, replies: fromOrigin.data?.replies })
    ? repliesFedizenLacks(origin, current.data.post, [current.data.post, ...current.data.ancestors, ...current.data.descendants], fromOrigin.data?.replies ?? [])
    : NO_POSTS), [origin?.host, origin?.id, current?.data, q.data, fromOrigin.data, fromOrigin.isError]); // eslint-disable-line react-hooks/exhaustive-deps
  const thread = useMemo(() => (focus ? buildThread(focus, current?.data.ancestors ?? [], [...(current?.data.descendants ?? []), ...originExtra], { sort, isMe }) : null), [focus, current?.data, originExtra, sort, isMe]);
  return {
    thread, loading: q.isLoading, refreshing: q.isFetching && !q.isLoading,
    error: q.isError ? 'unavailable' as const : q.data?.error, refetch: () => { opened.current = false; void q.refetch(); }, sort, setSort, signedIn: !!user,
    /** Never show an old private conversation body on upstream failure. */
    staleMs: undefined,
    /** The last read failed because Fedizen didn't answer in time (or couldn't be reached), not because it refused.
     *  Only Atlas's server can tell: a request that failed on the way to Atlas itself isn't called slow. */
    slow: !q.isError && !!q.data?.slow,
    /** Fedizen sent as many replies as it sends at most: there may be more on fedizen.net. */ capped: !!q.data?.capped,
    /** Posts added while the conversation was open, and when (ms). */ arrived: current?.arrived ?? EMPTY,
  };
}

const EMPTY: ReadonlyMap<string, number> = new Map();
const NO_POSTS: FedizenPost[] = [];
/** When the post itself didn't load because Fedizen didn't answer in time. */
export const SLOW_CONVERSATION = 'Fedizen is slow to answer right now. Atlas will keep trying.';
