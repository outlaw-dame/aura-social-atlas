import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getFedizenThread } from '@/lib/fedizen.functions';
import { getOriginReplies } from '@/lib/origin-replies.functions';
import { originOf, repliesFedizenLacks } from '@/lib/origin-replies';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { buildThread, type ReplySort } from '@/lib/thread';
import { nextReadIn, reconcile, sigOfThread, touches, withDeleted, type ThreadData } from '@/lib/thread-live';
import { useAtlasAuth } from './AuthState';
import { getFedizenStatus } from '@/lib/fedizen.functions';
import { fullAcct } from '@/lib/fedizen-feed';
import { LIVE_NOTICE_EVENT, LIVE_POST_EVENT, LIVE_THREAD_EVENT, useLiveState, watchConversationLive } from './LiveUpdates';
import { deletedPosts } from './useOwnPosts';

const SORT_KEY = 'atlas.thread.sort';
function savedSort(): ReplySort {
  try { const v = localStorage.getItem(SORT_KEY); return v === 'newest' || v === 'top' ? v : 'oldest'; } catch { return 'oldest'; }
}

// While a conversation is open and on screen it's read again every CHECK_MS (thread-live.ts): Fedizen's live stream
// only carries posts that land in the reader's Home and their notifications, not a stranger's reply in someone else's
// thread. Where the person has a live hub (Durable Streams), the hub watches the conversation instead, once for all
// their tabs, and says when it changed (LIVE_THREAD_EVENT); then the tab's own reads are a safety net
// (WATCHED_CHECK_MS). A read that didn't come back whole is tried again after 4 s and 12 s first (nextReadIn).
/** Live events in a burst lead to one read. */
const SETTLE_MS = 800;
/** The hub's lease on a watched conversation is 90 s (live-hub.server.ts WATCH_LEASE_MS): renewed well before. */
const WATCH_RENEW_MS = 60_000;

const key = (p: FedizenPost) => p.statusId ?? p.id;

/**
 * A post's conversation from Fedizen, arranged; the post that was tapped shows at once while the rest loads. Kept
 * up to date while open (thread-live.ts): read again on a live post or notification that may belong to it, every
 * 45 s while visible, on returning to the tab and on reconnecting. Edits, deletions and new replies show in place at
 * once; `arrived` says which posts were added while open, and when (the page keeps the reader's place and marks them).
 */
export function useThread(statusId: string | null, _seed?: FedizenPost) {
  // #344: a feed-card seed does not certify CURRENT thread visibility.
  // Only a provider-confirmed response from this mounted reader can display bodies.
  const { user } = useAtlasAuth();
  const read = useServerFn(getFedizenThread);
  const originFn = useServerFn(getOriginReplies);
  const statusFn = useServerFn(getFedizenStatus);
  // Same query as the rest of Atlas reads the connection with (useIsMe).
  const status = useQuery({ queryKey: ['fedizen-status', user?.id], queryFn: () => { if (!user) throw new Error('Atlas session unavailable'); return statusFn({ data: { expectedAtlasUserId: user.id } }); }, enabled: !!user, staleTime: 60_000 });
  const id = user?.id;
  // Reads in a row that didn't come back whole (Fedizen slow or refusing), for the retry pace.
  const failures = useRef(0);
  // Until this conversation has been read whole once, a read is what the reader is waiting on (the server lets it use
  // more of Atlas's minute with Fedizen); after that, reads only check for what's new. Trying again by hand is waiting too.
  const opened = useRef(false);
  const retryIn = useRef<number | undefined>(undefined);
  // The person's live hub watches this conversation (it says when it changes): this tab's own reads are a safety net.
  const watched = useRef(false);
  const q = useQuery({
    queryKey: ['fedizen-thread', id, statusId],
    queryFn: async () => {
      try {
        const r = await read({ data: { expectedAtlasUserId: id!, statusId: statusId!, ...(opened.current ? { refresh: true } : {}) } });
        failures.current = r.error && r.error !== 'not-found' ? failures.current + 1 : 0;
        retryIn.current = r.retryInMs;
        if (!r.error) opened.current = true;
        return r;
      } catch (e) { failures.current += 1; throw e; }
    },
    enabled: !!id && !!statusId,
    staleTime: 0, gcTime: 0, refetchOnMount: 'always', retry: false,
    refetchInterval: () => nextReadIn(failures.current, retryIn.current, watched.current),
  });
  const [sort, setSortState] = useState<ReplySort>(savedSort);
  const setSort = (s: ReplySort) => { setSortState(s); try { localStorage.setItem(SORT_KEY, s); } catch { /* per-device convenience only */ } };
  const me = fullAcct(status.isSuccess ? status.data?.handle : undefined)?.toLowerCase();
  const isMe = useCallback((p: FedizenPost) => !!me && fullAcct(p.acct ?? p.handle)?.toLowerCase() === me, [me]);
  const deleted = useSyncExternalStore(deletedPosts.subscribe, deletedPosts.snapshot, deletedPosts.snapshot);

  // What the reader is looking at, reconciled with each read of Fedizen.
  type View = { id: string; data: ThreadData; arrived: ReadonlyMap<string, number> };
  const [view, setView] = useState<View | null>(null);
  useEffect(() => { failures.current = 0; opened.current = false; retryIn.current = undefined; setView(null); }, [statusId, id]);
  useEffect(() => {
    const live = q.isFetchedAfterMount && q.isSuccess ? q.data : undefined;
    if (!id || !statusId || !live?.post) {
      // A fresh 401/403/429, remote deletion, or network failure may NOT
      // leave the last private conversation in component state.
      setView(null);
      return;
    }
    const data: ThreadData = { post: live.post, ancestors: live.ancestors, descendants: live.descendants };
    setView(v => {
      if (!v || v.id !== statusId || live.error)
        // A partial fresh post is NOT permission to carry older replies into
        // an unavailable/denied conversation. Start from the new payload.
        return { id: statusId, data, arrived: new Map() };
      const r = reconcile(v.data, data, { deleted, complete: true });
      if (!r.added.length) return { ...v, data: r.shown };
      const arrived = new Map(v.arrived);
      const at = Date.now();
      r.added.forEach(p => arrived.set(key(p), at));
      return { ...v, data: r.shown, arrived };
    });
  }, [q.data, statusId, id, q.isFetchedAfterMount, q.isSuccess]); // eslint-disable-line react-hooks/exhaustive-deps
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
    const onThread = (e: Event) => { if ((e as CustomEvent<{ statusId?: string }>).detail?.statusId === statusId) soon(); };
    window.addEventListener(LIVE_POST_EVENT, onPost);
    window.addEventListener(LIVE_NOTICE_EVENT, soon);
    window.addEventListener(LIVE_THREAD_EVENT, onThread);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(LIVE_POST_EVENT, onPost); window.removeEventListener(LIVE_NOTICE_EVENT, soon); window.removeEventListener(LIVE_THREAD_EVENT, onThread);
    };
  }, [statusId, refetch]);

  // Ask the person's live hub to watch it once it has been read whole (the hub starts from what this tab read), renew
  // the lease every minute while it stays open and the hub is being read, and stop when it closes.
  const live = useLiveState();
  const hub = live.connected ? live.hub : null;
  // Only a read made on this mount counts (main #366: nothing shown or watched from another query's last payload).
  const whole = q.isFetchedAfterMount && q.isSuccess && !!q.data?.post && !q.data.error;
  const sigRef = useRef<string | undefined>(undefined);
  sigRef.current = whole && q.data ? sigOfThread(q.data) : sigRef.current;
  // Read whole at least once (a later failed read doesn't stop the watch: the hub keeps trying too).
  const [readWhole, setReadWhole] = useState<string | null>(null);
  useEffect(() => { if (whole && statusId) setReadWhole(statusId); }, [whole, statusId]);
  const ready = !!statusId && readWhole === statusId;
  useEffect(() => {
    if (!id || !statusId || !hub || !ready) return;
    let stopped = false;
    // This tab's own lease: another tab closing the same conversation doesn't end the watch for this one.
    const sub = crypto.randomUUID();
    // Every renewal says what this tab last read, so a watch the hub has to start again starts from it, not blind.
    const ask = async () => {
      const ok = await watchConversationLive(hub, statusId, sub, true, sigRef.current);
      if (!stopped) watched.current = ok;
    };
    void ask();
    const renew = setInterval(() => void ask(), WATCH_RENEW_MS);
    return () => {
      stopped = true;
      clearInterval(renew);
      watched.current = false;
      void watchConversationLive(hub, statusId, sub, false);
    };
  }, [id, statusId, hub, ready]);

  const current = id && q.isFetchedAfterMount && q.isSuccess && q.data?.post && view?.id === statusId ? view : null;
  // A cached feed seed (even from this user) can precede an external block,
  // audience change or deletion. Show thread bodies ONLY after fresh provider
  // authorization on this mount, not from another query's last payload.
  const focus = current?.data.post;
  // Replies on the post's own server that Fedizen hasn't received (origin-replies.ts), read-only. Added when the thread
  // is built, never into what Fedizen sent, so a later read of Fedizen can't take them for deleted posts.
  const origin = originOf(current?.data.post.url ?? focus?.url);
  const fromOrigin = useQuery({
    // Per reader: their blocks and mutes are applied on the server.
    queryKey: ['origin-replies', id, origin?.host, origin?.id],
    queryFn: () => originFn({ data: { expectedAtlasUserId: id!, url: (current?.data.post.url ?? focus?.url)! } }),
    // Read once a conversation opens and every 5 minutes while it's on screen (not while the tab is hidden, not on
    // every focus): each read checks the reply authors with Fedizen, and that load counts toward its rate limit.
    enabled: !!id && !!origin && origin.host !== 'fedizen.net' && !!current && !q.data?.error, staleTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false,
    refetchInterval: 5 * 60_000, refetchIntervalInBackground: false,
  });
  const originExtra = useMemo(() => (origin && current && !q.data?.error && fromOrigin.data?.replies.length
    ? repliesFedizenLacks(origin, current.data.post, [current.data.post, ...current.data.ancestors, ...current.data.descendants], fromOrigin.data.replies)
    : NO_POSTS), [origin?.host, origin?.id, current?.data, fromOrigin.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const thread = useMemo(() => (focus ? buildThread(focus, current?.data.ancestors ?? [], [...(current?.data.descendants ?? []), ...originExtra], { sort, isMe }) : null), [focus, current?.data, originExtra, sort, isMe]);
  return {
    thread, loading: q.isLoading, refreshing: q.isFetching && !q.isLoading,
    error: q.isError ? 'unavailable' as const : q.data?.error, refetch: () => { opened.current = false; void q.refetch(); }, sort, setSort, signedIn: !!user,
    /** What's shown is the copy Atlas kept from a few minutes ago (Fedizen couldn't answer now): how old, in ms. */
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
