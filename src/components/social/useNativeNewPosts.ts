import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { useServerFn } from '@tanstack/react-start';
import { getNativeBonfireHomeLatest } from '@/lib/bonfire-private.functions';
import { nativeNewPosts } from '@/lib/bonfire-native-presentation';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { CHECK_MIN, nextCheckDelay } from '@/lib/home-timeline';
import { newPostFaces } from '@/lib/new-post-faces';
import { useAtlasAuth } from './AuthState';
import { useShownPosts } from './useIntelligence';
import { deviceCacheEpoch, subscribeDeviceCacheEpoch } from '@/lib/device-feed-cache';
import type { NativeBonfireSnapshot } from '@/lib/bonfire-private.functions';

/**
 * New posts for native (GraphQL) Home, as useHomeTimeline finds them for the REST one: the newest GraphQL page is
 * checked every 30 s while the reader is active (backing off to 5 min when nothing happens, never while the page is
 * hidden, at once when they come back), without reading each post. What's new waits behind the pill (the faces of who
 * posted, only from posts the reader's filters would show); showing them reads Home again from the top, with full
 * cards. `refresh` re-reads native Home; `list` is the feed's list element, to scroll back to.
 */
export function useNativeNewPosts(
  enabled: boolean, shown: readonly FedizenPost[], refresh: () => Promise<void>,
  list: RefObject<HTMLElement | null>,
  onAuthorityFailure: (status: NativeBonfireSnapshot['status']) => void,
) {
  const { user } = useAtlasAuth();
  const id = user?.id;
  const activeOwner = useRef(id); activeOwner.current = id;
  const latestFn = useServerFn(getNativeBonfireHomeLatest);
  const subscribeEpoch = useCallback((cb: () => void) =>
    subscribeDeviceCacheEpoch(id ?? '', cb), [id]);
  const readEpoch = useCallback(() => id ? deviceCacheEpoch(id) : 0, [id]);
  const ownerEpoch = useSyncExternalStore(subscribeEpoch, readEpoch, () => 0);
  type Waiting = { posts: FedizenPost[]; gap: boolean; ownerId?: string; epoch: number };
  const [pending, setPending] = useState<Waiting>({
    posts: [], gap: false, ownerId: id, epoch: ownerEpoch,
  });
  // Synchronous owner/epoch check: a retained pill cannot reveal old authors
  // for even one paint after another Atlas account signs in or a grant retires.
  const currentPending = enabled && id && pending.ownerId === id && pending.epoch === ownerEpoch
    ? pending : { posts: [] as FedizenPost[], gap: false, ownerId: id, epoch: ownerEpoch };
  const visible = useShownPosts(currentPending.posts);
  const faces = useMemo(() => newPostFaces(visible), [visible]);
  const state = useRef({ shown, pending: currentPending }); state.current = { shown, pending: currentPending };
  const delay = useRef(CHECK_MIN), lastActive = useRef(Date.now()), running = useRef(false), lastCheck = useRef(Date.now());

  // A new feed (account change, or after showing what was new) clears what was waiting.
  useEffect(() => {
    setPending({ posts: [], gap: false, ownerId: id, epoch: ownerEpoch });
  }, [id, enabled, ownerEpoch]);

  const check = useCallback(async () => {
    if (!id || !enabled || running.current || typeof document === 'undefined' || document.hidden) return false;
    running.current = true; lastCheck.current = Date.now();
    const requestEpoch = deviceCacheEpoch(id);
    try {
      const r = await latestFn({ data: { expectedAtlasUserId: id } }).catch(() => null);
      if (activeOwner.current !== id || deviceCacheEpoch(id) !== requestEpoch) return false;
      if (!r) return false;
      if (r.status !== 'available') {
        if (r.status !== 'unavailable') onAuthorityFailure(r.status);
        return false;
      }
      const { fresh, gap } = nativeNewPosts(r.posts, [...state.current.pending.posts, ...state.current.shown]);
      if (!fresh.length) return false;
      setPending(w => {
        const same = w.ownerId === id && w.epoch === requestEpoch;
        return { ownerId: id, epoch: requestEpoch, posts: [...fresh, ...(same ? w.posts : [])],
          gap: (same && w.gap) || gap };
      });
      return true;
    } finally { running.current = false; }
  }, [id, enabled, latestFn, onAuthorityFailure]);

  useEffect(() => {
    if (!enabled || !id) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    const schedule = () => { clearTimeout(timer); if (alive && !document.hidden) timer = setTimeout(tick, delay.current); };
    const tick = async () => {
      const found = await check();
      delay.current = nextCheckDelay(delay.current, found, Date.now() - lastActive.current < 60_000);
      schedule();
    };
    const active = () => { lastActive.current = Date.now(); };
    const onVisible = () => {
      if (document.hidden) { clearTimeout(timer); return; }
      if (Date.now() - lastCheck.current > CHECK_MIN) void tick(); else schedule();
    };
    const online = () => void tick();
    schedule();
    window.addEventListener('scroll', active, { passive: true, capture: true });
    window.addEventListener('pointerdown', active, { passive: true });
    window.addEventListener('keydown', active);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', online);
    return () => {
      alive = false; clearTimeout(timer);
      window.removeEventListener('scroll', active, { capture: true });
      window.removeEventListener('pointerdown', active);
      window.removeEventListener('keydown', active);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', online);
    };
  }, [enabled, id, check]);

  const [revealing, setRevealing] = useState(false);
  const reveal = useCallback(async () => {
    if (revealing || !enabled || !id || !currentPending.posts.length) return;
    const epoch = ownerEpoch;
    setRevealing(true);
    try {
      await refresh();
      if (activeOwner.current !== id || deviceCacheEpoch(id) !== epoch) return;
      setPending({ posts: [], gap: false, ownerId: id, epoch });
      const el = list.current;
      if (el) window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY - 96), behavior: 'smooth' });
    } finally { setRevealing(false); }
  }, [refresh, list, revealing, enabled, id, ownerEpoch, currentPending.posts.length]);

  return { newCount: visible.length, gap: currentPending.gap, faces, reveal, revealing };
}
