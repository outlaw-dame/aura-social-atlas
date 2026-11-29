import { useServerFn } from '@tanstack/react-start';
import { useEffect, useRef, type RefObject } from 'react';
import { getHomeMarker, setHomeMarker } from '@/lib/fedizen.functions';
import { clearPosition, findStep, readPosition, whereToOpen, writePosition } from '@/lib/reading-position';

type Post = { id: string; date?: string };

/** The element that scrolls the feed: Framework7's page content on the phone, the window on desktop. */
const scroller = (el: Element | null): HTMLElement | null => (el?.closest('.page-content') as HTMLElement | null) ?? null;
/** Where the readable area starts: below the phone's navbar (the page's top padding), or desktop's sticky header. */
const DESKTOP_TOP = 88;
function viewportTop(box: HTMLElement | null): number {
  if (!box) return DESKTOP_TOP;
  return box.getBoundingClientRect().top + (parseFloat(getComputedStyle(box).paddingTop) || 0);
}
const scrollBy = (box: HTMLElement | null, dy: number) => { if (box) box.scrollTop += dy; else window.scrollBy(0, dy); };
const MARKER_AFTER_MS = 60_000;

/**
 * Home opens where the reader left it (lib/reading-position has the how and why): the post that was at the top of the
 * screen, the same distance below the top, from this device or from Fedizen's marker when that was saved later (older
 * pages are loaded to find it, up to four). Corrections follow while pictures above it load, until the reader moves.
 * Where they are is kept on this device as they scroll, and on Fedizen a minute after they stop and when the page is
 * hidden. Posts are found by `data-post-id` inside `list`.
 */
export function useReadingPosition(uid: string | undefined, feed: 'home' | 'home-native', posts: Post[], list: RefObject<HTMLElement | null>, enabled: boolean, older: { has: boolean; loading: boolean; load: () => unknown }) {
  const getMarker = useServerFn(getHomeMarker), setMarker = useServerFn(setHomeMarker);
  const target = useRef<{ id: string; offset: number; date?: string } | null | undefined>(undefined);
  const restored = useRef(false), moved = useRef(false), loads = useRef(0);
  /** How many posts there were when an older page was asked for: the next is asked for only once it has arrived. */
  const askedAt = useRef<number | null>(null);
  const sent = useRef<string | null>(null), latest = useRef<string | null>(null);
  const state = useRef({ posts, older }); state.current = { posts, older };
  // Native GraphQL activity IDs and REST status IDs are not interchangeable.
  // Native restores locally until Fedizen exposes native Activity markers.
  const syncMarker = feed === 'home';

  useEffect(() => {
    target.current = undefined;
    restored.current = false;
    moved.current = false;
    loads.current = 0;
    askedAt.current = null;
    sent.current = null;
    latest.current = null;
  }, [uid, feed]);

  // Where to open: this device's position at once; Fedizen's marker if it turns out to be newer.
  useEffect(() => {
    if (!uid || !enabled || target.current !== undefined) return;
    const local = readPosition(uid, feed);
    target.current = whereToOpen(local, null);
    if (!syncMarker) return;
    let alive = true;
    void getMarker({ data: { expectedAtlasUserId: uid } }).then(m => {
      if (!alive || moved.current || !m || m.error) return;
      sent.current = m.lastRead;
      const next = whereToOpen(local, { id: m.lastRead, at: m.updatedAt });
      if (next && next.id !== target.current?.id) { target.current = next; restored.current = false; loads.current = 0; askedAt.current = null; tryRestore(); }
    }).catch(() => {});
    return () => { alive = false; };
    // tryRestore reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, enabled, feed, getMarker, syncMarker]);

  const tryRestore = () => {
    const t = target.current;
    const el = list.current;
    if (restored.current || moved.current || !t || !el) return;
    // Not on screen yet (a tab not shown): wait until it is (the ResizeObserver below tries again).
    if (!el.getClientRects().length) return;
    const { posts: ps, older: o } = state.current;
    if (!ps.length) return;
    // The post was at the very top: nothing to do (new posts slide in there).
    if (ps[0]!.id === t.id && t.offset >= -8) { restored.current = true; return; }
    const step = findStep(ps.map(p => p.id), t, o.has, loads.current);
    if (step === 'load') {
      // A page asked for is still on its way: wait for it, so renders meanwhile don't use up the four.
      if (askedAt.current !== null && ps.length <= askedAt.current) {
        if (o.loading) return;
        restored.current = true; // it came back with nothing (failed): stop looking
        return;
      }
      askedAt.current = ps.length; loads.current++;
      void o.load();
      return;
    }
    if (step === 'stop') { restored.current = true; return; }
    const box = scroller(el);
    const place = () => {
      const post = el.querySelector<HTMLElement>(`[data-post-id="${CSS.escape(t.id)}"]`);
      if (!post || moved.current) return;
      scrollBy(box, post.getBoundingClientRect().top - (viewportTop(box) + t.offset));
    };
    place();
    restored.current = true;
    // Pictures above it load after this and push it down: put it back, until the reader moves.
    for (const ms of [250, 800, 1600, 3000]) setTimeout(place, ms);
  };
  // Every time posts arrive (the first page, or an older one loaded to find it), and when Home comes on screen.
  useEffect(() => { if (enabled) requestAnimationFrame(tryRestore); });
  useEffect(() => {
    const el = list.current;
    if (!enabled || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => { if (!restored.current) tryRestore(); });
    ro.observe(el);
    return () => ro.disconnect();
    // tryRestore reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, list]);

  // The reader moving takes over from restoring; where they are is kept.
  useEffect(() => {
    if (!uid || !enabled) return;
    const el = list.current;
    const box = scroller(el);
    // Only the reader scrolling Home counts: wheel or a finger moving in Home's own scroller, or scrolling keys while
    // Home is on screen. A tap on a tab or a post doesn't, nor does scrolling another tab while Home is hidden.
    const stop = (e: Event) => {
      const root = list.current;
      if (!root || !root.getClientRects().length) return;
      if (e.type === 'keydown') {
        if (!['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes((e as KeyboardEvent).key)) return;
      } else if (box && !(e.target instanceof Node && box.contains(e.target))) return;
      moved.current = true;
    };
    let frame = 0, markerTimer: ReturnType<typeof setTimeout> | undefined;
    const sendMarker = () => {
      clearTimeout(markerTimer);
      const id = latest.current;
      if (!syncMarker || !id || id === sent.current) return;
      sent.current = id;
      void setMarker({ data: { expectedAtlasUserId: uid, lastRead: id } }).catch(() => { sent.current = null; });
    };
    const save = () => {
      frame = 0;
      if (!restored.current && !moved.current) return; // not before the reader is where they were
      const root = list.current;
      if (!root) return;
      const top = viewportTop(box);
      const items = root.querySelectorAll<HTMLElement>('[data-post-id]');
      for (const [i, item] of [...items].entries()) {
        const r = item.getBoundingClientRect();
        if (r.bottom <= top + 1) continue;
        const id = item.dataset.postId!;
        const date = state.current.posts.find(p => p.id === id)?.date;
        // At the top of the feed: open there next time (where new posts slide in).
        if (i === 0 && r.top - top >= -8) clearPosition(uid, feed);
        else writePosition(uid, feed, { id, offset: Math.round(r.top - top), ...(date ? { date } : {}) });
        if (latest.current !== id) { latest.current = id; clearTimeout(markerTimer); markerTimer = setTimeout(sendMarker, MARKER_AFTER_MS); }
        return;
      }
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(save); };
    const hidden = () => { if (document.visibilityState === 'hidden') { save(); sendMarker(); } };
    const leaving = () => { save(); sendMarker(); };
    const target: HTMLElement | Window = box ?? window;
    for (const ev of ['wheel', 'touchmove', 'keydown'] as const) window.addEventListener(ev, stop, { passive: true, capture: true });
    target.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', leaving);
    return () => {
      for (const ev of ['wheel', 'touchmove', 'keydown'] as const) window.removeEventListener(ev, stop, { capture: true });
      target.removeEventListener('scroll', onScroll);
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', leaving);
      if (frame) cancelAnimationFrame(frame);
      sendMarker();
    };
  }, [uid, enabled, feed, list, setMarker, syncMarker]);
}
