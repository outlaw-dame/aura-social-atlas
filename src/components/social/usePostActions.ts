import { useState, useSyncExternalStore } from 'react';
import { useServerFn } from '@tanstack/react-start';
import { useAtlasAuth } from './AuthState';
import { LIBRARY_PROBLEM } from './useFedizenLibrary';
import { setFedizenReaction } from '@/lib/fedizen.functions';
import { requestQuote } from '@/lib/compose-intent';
import { usePostAudience } from './usePostAudience';
import type { FedizenPost } from '@/lib/fedizen-feed';

export { AUDIENCE_LABEL, compactCount, replyMention, replyVisibility } from '@/lib/post-actions';

/**
 * Like and boost, shared by every view (phone and desktop, every feed), so a post liked in one shows as liked in all.
 * Like Save, one write per post and kind at a time: while it's in flight that button is disabled, so writes reach
 * Fedizen in the order the person made them. The count moves with the tap and settles on what Fedizen answers.
 */
type Kind = 'like' | 'boost';
type Entry = { on: boolean; count: number; pending: boolean };
const store = (() => {
  let owner: string | undefined;
  let entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  const emit = () => { entries = new Map(entries); listeners.forEach(l => l()); };
  return {
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    snapshot: () => entries,
    own: (userId: string | undefined) => { if (owner !== userId) { owner = userId; entries = new Map(); } },
    /** Writes only while `userId` still owns the store: a reply that lands after an account switch is dropped. */
    set: (userId: string, key: string, e: Entry) => { if (owner !== userId) return; entries.set(key, e); emit(); },
  };
})();
export const _reactionStoreForTests = store;
const keyOf = (statusId: string, kind: Kind) => `${kind}:${statusId}`;

type Post = Pick<FedizenPost, 'statusId' | 'liked' | 'boosted' | 'counts'> & Partial<FedizenPost>;

/** A boost or quote shows the post to the booster's followers, so only a public or quiet-public post can have one
 *  (Mastodon's rule). An unknown audience is read from Fedizen first (usePostAudience), never assumed. */
export const NOT_BOOSTABLE = 'Only public posts can be boosted or quoted.';
const sharable = (v: FedizenPost['visibility']) => v === 'public' || v === 'unlisted';
const REACTION_PROBLEM = { 'not-boostable': NOT_BOOSTABLE, 'audience-unknown': 'Fedizen couldn’t say just now who can see that post. Try again in a moment.' } as const;

export function useReactions() {
  const { user } = useAtlasAuth();
  const write = useServerFn(setFedizenReaction);
  const audienceOf = usePostAudience();
  store.own(user?.id);
  const entries = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const [error, setError] = useState<string | null>(null);
  const base = (p: Post, kind: Kind): Entry => ({
    on: kind === 'like' ? !!p.liked : !!p.boosted,
    count: (kind === 'like' ? p.counts?.likes : p.counts?.boosts) ?? 0,
    pending: false,
  });
  const state = (p: Post, kind: Kind): Entry => (p.statusId ? entries.get(keyOf(p.statusId, kind)) : undefined) ?? base(p, kind);
  const toggle = async (p: Post, kind: Kind) => {
    if (!user || !p.statusId) return;
    const k = keyOf(p.statusId, kind), was = state(p, kind);
    if (was.pending) return;
    const on = !was.on;
    setError(null);
    const uid = user.id;
    if (kind === 'boost' && on && !sharable(p.visibility) && p.id && !p.id.startsWith('g-')) {
      // Fedizen sent the card without its audience: ask before boosting (the server checks again in any case).
      store.set(uid, k, { ...was, pending: true });
      const r = await audienceOf(p as FedizenPost);
      if (!r.ok || !sharable(r.post.visibility)) { store.set(uid, k, { ...was, pending: false }); setError(r.ok ? NOT_BOOSTABLE : r.message); return; }
    }
    store.set(uid, k, { on, count: Math.max(0, was.count + (on ? 1 : -1)), pending: true });
    try {
      const r = await write({ data: { expectedAtlasUserId: uid, statusId: p.statusId, kind, on } });
      if (!r.ok) { store.set(uid, k, { ...was, pending: false }); setError(r.error in REACTION_PROBLEM ? REACTION_PROBLEM[r.error as keyof typeof REACTION_PROBLEM] : LIBRARY_PROBLEM[r.error as keyof typeof LIBRARY_PROBLEM]); return; }
      store.set(uid, k, { on: r.on, count: r.count ?? Math.max(0, was.count + (r.on === was.on ? 0 : r.on ? 1 : -1)), pending: false });
    } catch {
      store.set(uid, k, { ...was, pending: false });
      setError(LIBRARY_PROBLEM.unavailable);
    }
  };
  /** Boost → Quote: the composer opens with the post attached once Fedizen has said it's public or quiet public. */
  const quote = async (p: FedizenPost) => {
    setError(null);
    const r = await audienceOf(p);
    if (!r.ok) { setError(r.message); return; }
    if (!sharable(r.post.visibility) && !r.post.id.startsWith('g-')) { setError(NOT_BOOSTABLE); return; }
    requestQuote(r.post);
  };
  return { state, toggle, quote, error, canAct: !!user };
}


/** Share a post's link: the system share sheet where there is one, else copy it. Resolves to 'copied' or 'shared'. */
export async function sharePost(p: Pick<FedizenPost, 'url' | 'author'>): Promise<'shared' | 'copied' | null> {
  try {
    if (typeof navigator !== 'undefined' && navigator.share) { await navigator.share({ title: `Post by ${p.author}`, url: p.url }); return 'shared'; }
    await navigator.clipboard.writeText(p.url);
    return 'copied';
  } catch { return null; }
}
