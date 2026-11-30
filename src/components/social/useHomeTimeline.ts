import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getFedizenHomeLatest, getFedizenHomePage, type FedizenHome } from '@/lib/fedizen.functions';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { CHECK_MAX, CHECK_MIN, livePageOverlaps, newerThan, nextCheckDelay } from '@/lib/home-timeline';
import { homeDenialRequiresRevocation, homeHeadHasMissingEntries, refreshedHomeHead } from '@/lib/home-provider-authority';
import { deviceCacheEpoch, subscribeDeviceCacheEpoch } from '@/lib/device-feed-cache';
import { revokeOwnerDeviceFeeds } from '@/lib/device-cache-policy';
import { useReading } from '@/lib/reading-prefs';
import { useAtlasAuth } from './AuthState';
import { useShownPosts } from './useIntelligence';
import { newPostFaces } from '@/lib/new-post-faces';
import { LIVE_NOTICE_EVENT, LIVE_POST_EVENT, livePosts } from './LiveUpdates';
import { useLoadMoreSentinel, useOlderPages } from './useOlderPages';

const NO_POSTS: FedizenPost[] = [];
type Waiting = { posts: FedizenPost[]; gap: boolean; next?: string };
const NO_WAITING: Waiting = { posts: [], gap: false };

/** The element that scrolls the feed: Framework7's page content on the phone, the window on desktop. */
const scroller = (el: Element | null): HTMLElement | null => (el?.closest('.page-content') as HTMLElement | null) ?? null;

function preload(posts: FedizenPost[]) {
  for (const p of posts) for (const src of [p.image, p.avatar]) if (src) { const i = new Image(); i.decoding = 'async'; i.src = src; }
}

/**
 * Home that stays fresh without moving what's being read (lib/home-timeline has the how and why):
 * - opens only after a current provider-authorized Home read (never an unverified disk snapshot);
 * - checks every 30 s while the person is reading, backing off to 5 min when nothing happens, never while the page
 *   is hidden, and right away when they come back or the network does;
 * - new posts the person's filters would show wait behind "N new posts" (images loaded ahead); at the very top they
 *   slide straight in, unless Slow mode is on;
 * - the next older page is fetched before the reader reaches the end.
 * `list` is the feed's list element (to tell "at the top" and to scroll back to it).
 */
export function useHomeTimeline(data: FedizenHome | undefined, enabled: boolean, list: RefObject<HTMLElement | null>, dataUpdatedAt = 0) {
  const { user } = useAtlasAuth();
  const id = user?.id;
  const activeUser = useRef(id);
  activeUser.current = id;
  // Synchronously hide pending post previews and their author faces when
  // an OAuth identity, tab revocation or moderation fence changes.
  const subscribeEpoch = useCallback((cb: () => void) =>
    subscribeDeviceCacheEpoch(id ?? '', cb), [id]);
  const readEpoch = useCallback(() => id ? deviceCacheEpoch(id) : 0, [id]);
  const cacheEpoch = useSyncExternalStore(subscribeEpoch, readEpoch, () => 0);
  const qc = useQueryClient();
  const latestFn = useServerFn(getFedizenHomeLatest), pageFn = useServerFn(getFedizenHomePage);
  const { slowMode } = useReading();
  const key = useMemo(() => ['fedizen-home', id] as const, [id]);

  // Older pages, below the first: read one page ahead and kept in the query cache (useOlderPages), so leaving Home and
  // coming back doesn't read them again. They belong to the first page they continued from.
  // A persisted Home cursor is not yet confirmed against the live first page.
  // Never continue old pages until latest success proves overlapping posts.
  const savedFirstPage = !!data?.savedAt || !!(data as (FedizenHome & { kept?: boolean }) | undefined)?.kept;
  const older = useOlderPages(key, data?.posts ?? NO_POSTS, data?.next,
    async (max: string) => {
      const ownerId = id!;
      const issuedEpoch = deviceCacheEpoch(ownerId);
      const page = await pageFn({ data: { expectedAtlasUserId: ownerId, max } })
        .catch(() => ({ posts: [] as FedizenPost[], error: 'unavailable' as const }));
      // Older cursors are independently authorized. An old grant's late
      // response cannot enter this (or a new) owner's cache after a fence.
      if (activeUser.current !== ownerId || deviceCacheEpoch(ownerId) !== issuedEpoch)
        return { posts: [] as FedizenPost[], error: 'unavailable' as const };
      // A definitive 401/403 on pagination is as authoritative as a 401/403
      // on the newest page. Throwing inside useOlderPages alone would retain
      // already-visible old pages and their native/IndexedDB representations.
      if (homeDenialRequiresRevocation(
        page.error, ownerId, activeUser.current, issuedEpoch, deviceCacheEpoch(ownerId),
      )) {
        await revokeOwnerDeviceFeeds(qc, ownerId);
      }
      return page;
    },
    !!id && enabled && !savedFirstPage);
  const posts = useMemo(() => [...(data?.posts ?? []), ...older.posts], [data?.posts, older.posts]);
  const loadOlder = older.loadMore;

  // New posts waiting behind the pill.
  const [waitingState, setWaitingState] = useState<Waiting & { ownerId?: string; epoch: number }>({
    ...NO_WAITING, ownerId: id, epoch: cacheEpoch,
  });
  const pending = waitingState.ownerId === id && waitingState.epoch === cacheEpoch
    ? waitingState : NO_WAITING;
  const setPending = useCallback((update: Waiting | ((previous: Waiting) => Waiting)) => {
    setWaitingState(previous => {
      const eligible = previous.ownerId === id && previous.epoch === cacheEpoch
        ? previous : NO_WAITING;
      const next = typeof update === 'function' ? update(eligible) : update;
      return { ...next, ownerId: id, epoch: cacheEpoch };
    });
  }, [id, cacheEpoch]);
  const shownPending = useShownPosts(pending.posts);
  const shown = shownPending.length;
  // The faces on the new-posts pill: only people whose waiting posts the filters would show.
  const faces = useMemo(() => newPostFaces(shownPending), [shownPending]);
  const atTop = useCallback(() => {
    const el = list.current;
    if (!el) return false;
    const box = scroller(el);
    const top = el.getBoundingClientRect().top - (box ? box.getBoundingClientRect().top : 0);
    return top >= -8; // the first post hasn't been scrolled past
  }, [list]);
  const scrollToList = useCallback(() => {
    const el = list.current;
    if (!el) return;
    const box = scroller(el);
    const offset = 96;
    // On the phone the page's top padding is the navbar's height: land just below it.
    if (box) box.scrollTo({ top: Math.max(0, box.scrollTop + el.getBoundingClientRect().top - box.getBoundingClientRect().top - (parseFloat(getComputedStyle(box).paddingTop) || 0) - 8), behavior: 'smooth' });
    else window.scrollTo({ top: Math.max(0, window.scrollY + el.getBoundingClientRect().top - offset), behavior: 'smooth' });
  }, [list]);

  const put = useCallback((fresh: FedizenPost[], gap: boolean, next?: string) => {
    qc.setQueryData<FedizenHome & { kept?: boolean }>(key, d => {
      if (!d) return d;
      if (gap) {
        // This is a complete new first page, so its new cursor is authoritative.
        const { kept: _kept, ...rest } = d;
        return { ...rest, posts: fresh, next, savedAt: undefined };
      }
      return { ...d, posts: [...fresh, ...d.posts.filter(p => !fresh.some(f => f.id === p.id))] };
    });
  }, [qc, key]);

  const reveal = useCallback(() => {
    if (!pending.posts.length) return;
    put(pending.posts, pending.gap, pending.next);
    setPending({ posts: [], gap: false });
    scrollToList();
  }, [pending, put, scrollToList]);

  const delay = useRef(CHECK_MIN), lastCheck = useRef(0), lastActive = useRef(Date.now()), running = useRef(false);
  const state = useRef({ posts, pending, slowMode, enabled }); state.current = { posts, pending, slowMode, enabled };
  const check = useCallback(async () => {
    if (!id || !state.current.enabled || running.current || typeof document === 'undefined' || document.hidden) return false;
    running.current = true; lastCheck.current = Date.now();
    const startedAtEpoch = deviceCacheEpoch(id);
    const firstPageAtDispatch = qc.getQueryData<FedizenHome & { kept?: boolean }>(key);
    try {
      const r = await latestFn({ data: { expectedAtlasUserId: id } }).catch(() => null);
      if (!r) return false;
      // An explicit provider 401/403 or removed Atlas grant must NOT leave
      // the Home that the owner is no longer allowed to access onscreen.
      // Transient 429/unavailable is not evidence of revocation.
      if ('error' in r && r.error) {
        // An unrelated Home data update may replace its query object while
        // Fedizen is rejecting this SAME owner/grant. Authorization denial
        // supersedes that update; only owner/epoch transitions discard it.
        if (homeDenialRequiresRevocation(
          r.error, id, activeUser.current, startedAtEpoch, deviceCacheEpoch(id),
        )) {
          setPending({ posts: [], gap: false });
          await revokeOwnerDeviceFeeds(qc, id);
        }
        return false;
      }
      // A Fedizen disconnect, mute, OAuth re-grant or complete Home refresh
      // may have occurred while the newest page was in flight. Do not merge
      // the old response into a newer owner or moderation generation.
      if (activeUser.current !== id || deviceCacheEpoch(id) !== startedAtEpoch ||
          qc.getQueryData(key) !== firstPageAtDispatch) return false;
      const { posts: current, pending: waiting, slowMode: slow } = state.current;
      const cached = firstPageAtDispatch;
      if (cached?.connected && cached.error !== 'expired' &&
          homeHeadHasMissingEntries([...waiting.posts, ...cached.posts], r.posts)) {
        // The current full first page omitted something that was previously
        // visible in its provable coverage window. That may mean a direct
        // Fedizen block/mute, deletion, privacy change, or follow graph change.
        // A partial first-page rewrite would leave old cursors, native Home,
        // and other owner feeds holding now-invalid cards. Fence ALL owner feed
        // queries and disk snapshots before the next clean hydration.
        setPending({ posts: [], gap: false });
        await revokeOwnerDeviceFeeds(qc, id);
        return false;
      }
      // No observed removal. Still replace provider-matching card bodies:
      // edits/visibility changes must not wait until new post IDs arrive.
      if (cached?.connected && cached.error !== 'expired' && r.posts.length) {
        qc.setQueryData<FedizenHome & { kept?: boolean }>(key, d =>
          d === cached ? { ...d, posts: refreshedHomeHead(d.posts, r.posts) } : d);
        // A preview held behind "N new posts" is also a retained provider
        // representation. Refresh matching edits/visibility before reveal,
        // without promoting new arrivals or disturbing scroll position.
        if (waiting.posts.length) {
          const latestIds = new Set(r.posts.map(p => p.id));
          if (waiting.posts.some(p => latestIds.has(p.id))) {
            setPending(w => ({ ...w, posts: refreshedHomeHead(w.posts, r.posts) }));
          }
        }
      }
      if (cached && (cached.kept || cached.savedAt)) {
        if (!livePageOverlaps(current, r.posts)) {
          // A changed follow/block/mute graph or a large arrival gap can make
          // a stored first page unrelated to the new authoritative timeline.
          // Refresh it instead of using an obsolete older-page cursor.
          void qc.refetchQueries({ queryKey: key, exact: true });
          return false;
        }
        qc.setQueryData<FedizenHome & { kept?: boolean }>(key, d => {
          if (!d) return d;
          const { kept: _kept, ...rest } = d;
          return { ...rest, savedAt: undefined, next: r.next };
        });
      }
      if (r.notices) qc.setQueryData<FedizenHome>(key, d => (d ? { ...d, notices: r.notices! } : d));
      const { fresh, gap } = newerThan([...waiting.posts, ...current], r.posts);
      if (!fresh.length) return false;
      preload(fresh);
      if (!slow && !waiting.posts.length && !gap && atTop()) put(fresh, false);
      else setPending(w => ({ posts: [...fresh, ...w.posts], gap: w.gap || gap, next: gap ? r.next : w.next }));
      return true;
    } finally { running.current = false; }
  }, [id, latestFn, qc, key, put, atTop, setPending]);

  // The checking rhythm.
  useEffect(() => {
    if (!enabled || !id) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    const schedule = () => { clearTimeout(timer); if (alive && !document.hidden) timer = setTimeout(tick, delay.current); };
    const tick = async () => {
      const found = await check();
      // With posts arriving live, the check is only a safety net.
      delay.current = livePosts() ? CHECK_MAX : nextCheckDelay(delay.current, found, Date.now() - lastActive.current < 60_000);
      schedule();
    };
    const active = () => { lastActive.current = Date.now(); };
    const visible = () => {
      if (document.hidden) { clearTimeout(timer); return; }
      if (Date.now() - lastCheck.current > CHECK_MIN) void tick(); else schedule();
    };
    const online = () => void tick();
    // Opening on a Home kept from earlier: check now rather than in 30 s.
    if (Date.now() - Math.max(dataUpdatedAt, lastCheck.current) > CHECK_MIN) void tick(); else schedule();
    window.addEventListener('scroll', active, { passive: true, capture: true });
    window.addEventListener('pointerdown', active, { passive: true });
    window.addEventListener('keydown', active);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', online);
    return () => {
      alive = false; clearTimeout(timer);
      window.removeEventListener('scroll', active, { capture: true });
      window.removeEventListener('pointerdown', active);
      window.removeEventListener('keydown', active);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', online);
    };
  }, [enabled, id, check, dataUpdatedAt]);

  // Live updates (LiveUpdates): a new post goes where a check's would — in at the top, or behind "N new posts"; an
  // edited one replaces itself; a notification refreshes Activity's list on Home.
  useEffect(() => {
    if (!enabled || !id) return;
    const onPost = (e: Event) => {
      // Do not reinsert a post from a pending live event after a cross-tab
      // moderation revoke or while React is switching Atlas accounts.
      if (activeUser.current !== id || deviceCacheEpoch(id) !== cacheEpoch) return;
      const { post, edited } = (e as CustomEvent<{ post: FedizenPost; edited: boolean }>).detail;
      if (edited) { qc.setQueryData<FedizenHome>(key, d => (d ? { ...d, posts: d.posts.map(p => (p.id === post.id ? { ...p, ...post } : p)) } : d)); return; }
      const { posts: current, pending: waiting, slowMode: slow } = state.current;
      if ([...waiting.posts, ...current].some(p => p.id === post.id)) return;
      preload([post]);
      if (!slow && !waiting.posts.length && atTop()) put([post], false);
      else setPending(w => ({ ...w, posts: [post, ...w.posts] }));
    };
    const onNotice = () => { if (Date.now() - lastCheck.current > 5_000) void check(); };
    window.addEventListener(LIVE_POST_EVENT, onPost);
    window.addEventListener(LIVE_NOTICE_EVENT, onNotice);
    return () => { window.removeEventListener(LIVE_POST_EVENT, onPost); window.removeEventListener(LIVE_NOTICE_EVENT, onNotice); };
  }, [enabled, id, qc, key, put, atTop, check, cacheEpoch, setPending]);

  // Fetch the next older page a couple of screens before the reader gets there.
  const sentinel = useLoadMoreSentinel(enabled && older.hasMore && !older.failed, loadOlder);

  return {
    posts, newCount: shown, gap: pending.gap, faces, reveal,
    sentinel, hasOlder: older.hasMore, loadingOlder: older.loading, olderFailed: older.failed, loadOlder,
  };
}
