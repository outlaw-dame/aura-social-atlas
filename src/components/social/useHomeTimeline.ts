import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getFedizenHomeLatest, getFedizenHomePage, type FedizenHome } from '@/lib/fedizen.functions';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { CHECK_MAX, CHECK_MIN, newerThan, nextCheckDelay } from '@/lib/home-timeline';
import { useReading } from '@/lib/reading-prefs';
import { useAtlasAuth } from './AuthState';
import { useShownPosts } from './useIntelligence';
import { newPostFaces } from '@/lib/new-post-faces';
import { LIVE_NOTICE_EVENT, LIVE_POST_EVENT, livePosts } from './LiveUpdates';
import { useLoadMoreSentinel, useOlderPages } from './useOlderPages';
import { VERIFY_PAGES, verifyView, type HomeSnapshot } from '@/lib/home-snapshot';

const NO_POSTS: FedizenPost[] = [];

/** The element that scrolls the feed: Framework7's page content on the phone, the window on desktop. */
const scroller = (el: Element | null): HTMLElement | null => (el?.closest('.page-content') as HTMLElement | null) ?? null;

function preload(posts: FedizenPost[]) {
  for (const p of posts) for (const src of [p.image, p.avatar]) if (src) { const i = new Image(); i.decoding = 'async'; i.src = src; }
}

/**
 * Home that stays fresh without moving what's being read (lib/home-timeline has the how and why):
 * - opens on the Home kept on this device, then checks for new posts at once;
 * - checks every 30 s while the person is reading, backing off to 5 min when nothing happens, never while the page
 *   is hidden, and right away when they come back or the network does;
 * - new posts the person's filters would show wait behind "N new posts" (images loaded ahead); at the very top they
 *   slide straight in, unless Slow mode is on;
 * - the next older page is fetched before the reader reaches the end.
 * `list` is the feed's list element (to tell "at the top" and to scroll back to it).
 */
export function useHomeTimeline(data: FedizenHome | undefined, enabled: boolean, list: RefObject<HTMLElement | null>, dataUpdatedAt = 0,
  kept?: { restored: HomeSnapshot | null; drop: () => void }) {
  const { user } = useAtlasAuth();
  const id = user?.id;
  const qc = useQueryClient();
  const latestFn = useServerFn(getFedizenHomeLatest), pageFn = useServerFn(getFedizenHomePage);
  const { slowMode } = useReading();
  const key = useMemo(() => ['fedizen-home', id] as const, [id]);

  // Older Home pages remain only within this mounted reading session.
  // Reopening Home must re-authorize each older cursor with Fedizen (#344).
  const older = useOlderPages(key, data?.posts ?? NO_POSTS, data?.next,
    (max: string) => pageFn({ data: { expectedAtlasUserId: id!, max } }).catch(() => ({ posts: [] as FedizenPost[], error: 'unavailable' as const })),
    !!id && enabled);
  const fresh = useMemo(() => [...(data?.posts ?? []), ...older.posts], [data?.posts, older.posts]);
  const loadOlder = older.loadMore;
  // Home kept on this device (lib/home-snapshot): shown as it was, then checked against each page Fedizen sends.
  const keptPosts = kept?.restored?.posts;
  // Kept posts below what Fedizen has answered for: older pages are read to check them (VERIFY_PAGES at most); after
  // that many answered pages, any still not sent are taken as gone, so nothing old lingers.
  const [olderChecks, setOlderChecks] = useState(0);
  useEffect(() => { setOlderChecks(0); }, [keptPosts]);
  const freshReady = !!data && !data.restored;
  const settled = olderChecks >= VERIFY_PAGES && !older.loading && !older.failed;
  const view = useMemo(() => (keptPosts
    ? verifyView(keptPosts, freshReady ? fresh : NO_POSTS, { complete: freshReady && (!older.hasMore || settled) })
    : null), [keptPosts, freshReady, fresh, older.hasMore, settled]);
  const posts = view ? view.posts : fresh;
  const unchecked = view && freshReady ? view.unchecked : 0;
  useEffect(() => {
    if (!enabled || !unchecked || olderChecks >= VERIFY_PAGES || !older.hasMore || older.loading || older.failed) return;
    setOlderChecks(c => c + 1);
    void loadOlder();
  }, [enabled, unchecked, olderChecks, older.hasMore, older.loading, older.failed, loadOlder]);
  // What may be kept on the device again: not kept posts Fedizen hasn't answered for yet.
  const keepable = useMemo(() => {
    if (!view?.uncheckedIds.length) return posts;
    const skip = new Set(view.uncheckedIds);
    return posts.filter(p => !skip.has(p.id));
  }, [view, posts]);

  // New posts waiting behind the pill.
  const [pending, setPending] = useState<{ posts: FedizenPost[]; gap: boolean; next?: string }>({ posts: [], gap: false });
  const waitingPosts = useMemo(() => {
    if (!view?.held.length) return pending.posts;
    const seen = new Set<string>();
    return [...view.held, ...pending.posts].filter(p => !seen.has(p.id) && !!seen.add(p.id));
  }, [view?.held, pending.posts]);
  const shownPending = useShownPosts(waitingPosts);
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
    qc.setQueryData<FedizenHome>(key, d => (d ? (gap ? { ...d, posts: fresh, ...(next ? { next } : {}) } : { ...d, posts: [...fresh, ...d.posts.filter(p => !fresh.some(f => f.id === p.id))] }) : d));
  }, [qc, key]);

  const reveal = useCallback(() => {
    // Showing what's new ends the kept copy: Home becomes Fedizen's pages as they are.
    if (view) { kept?.drop(); if (pending.posts.length) put(pending.posts, pending.gap, pending.next); setPending({ posts: [], gap: false }); scrollToList(); return; }
    if (!pending.posts.length) return;
    put(pending.posts, pending.gap, pending.next);
    setPending({ posts: [], gap: false });
    scrollToList();
  }, [pending, put, scrollToList, view, kept]);

  const delay = useRef(CHECK_MIN), lastCheck = useRef(0), lastActive = useRef(Date.now()), running = useRef(false);
  // What's already known, so a check doesn't count it again: held kept-copy posts and Fedizen's own pages too.
  const known = useMemo(() => (view ? [...view.held, ...view.posts, ...fresh] : posts), [view, fresh, posts]);
  const state = useRef({ posts: known, pending, slowMode, enabled, keptShown: !!view }); state.current = { posts: known, pending, slowMode, enabled, keptShown: !!view };
  const check = useCallback(async () => {
    if (!id || !state.current.enabled || running.current || typeof document === 'undefined' || document.hidden) return false;
    running.current = true; lastCheck.current = Date.now();
    try {
      const r = await latestFn({ data: { expectedAtlasUserId: id } }).catch(() => null);
      if (!r || 'error' in r && r.error) return false;
      // Fedizen answered: the Home on screen is no longer a saved one.
      qc.setQueryData<FedizenHome>(key, d => (d?.savedAt ? { ...d, savedAt: undefined } : d));
      if (r.notices) qc.setQueryData<FedizenHome>(key, d => (d ? { ...d, notices: r.notices! } : d));
      const { posts: current, pending: waiting, slowMode: slow } = state.current;
      const { fresh, gap } = newerThan([...waiting.posts, ...current], r.posts);
      if (!fresh.length) return false;
      preload(fresh);
      if (!slow && !waiting.posts.length && !gap && atTop() && !state.current.keptShown) put(fresh, false);
      else setPending(w => ({ posts: [...fresh, ...w.posts], gap: w.gap || gap, next: gap ? r.next : w.next }));
      return true;
    } finally { running.current = false; }
  }, [id, latestFn, qc, key, put, atTop]);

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
      const { post, edited } = (e as CustomEvent<{ post: FedizenPost; edited: boolean }>).detail;
      if (edited) { qc.setQueryData<FedizenHome>(key, d => (d ? { ...d, posts: d.posts.map(p => (p.id === post.id ? { ...p, ...post } : p)) } : d)); return; }
      const { posts: current, pending: waiting, slowMode: slow } = state.current;
      if ([...waiting.posts, ...current].some(p => p.id === post.id)) return;
      preload([post]);
      if (!slow && !waiting.posts.length && atTop() && !state.current.keptShown) put([post], false);
      else setPending(w => ({ ...w, posts: [post, ...w.posts] }));
    };
    const onNotice = () => { if (Date.now() - lastCheck.current > 5_000) void check(); };
    window.addEventListener(LIVE_POST_EVENT, onPost);
    window.addEventListener(LIVE_NOTICE_EVENT, onNotice);
    return () => { window.removeEventListener(LIVE_POST_EVENT, onPost); window.removeEventListener(LIVE_NOTICE_EVENT, onNotice); };
  }, [enabled, id, qc, key, put, atTop, check]);

  // Fetch the next older page a couple of screens before the reader gets there.
  const sentinel = useLoadMoreSentinel(enabled && older.hasMore && !older.failed, loadOlder);

  return {
    posts, keepable, newCount: shown, gap: pending.gap || !!view?.gap, faces, reveal,
    sentinel, hasOlder: older.hasMore, loadingOlder: older.loading, olderFailed: older.failed, loadOlder,
  };
}
