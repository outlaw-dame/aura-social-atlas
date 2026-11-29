import { useCallback, useEffect, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getFediFollow, getFediProfile, getFediTaggedPosts, getProfilePosts, setFediFollow, type FollowState } from '@/lib/fedi-profile.functions';
import type { FediProfile } from '@/lib/fedi-profile';
import { mergeProfilePosts } from '@/lib/profile-posts';
import { getFedizenStatus } from '@/lib/fedizen.functions';
import { fullAcct } from '@/lib/fedizen-feed';
import { voiceExclusionKey } from '@/lib/voices';
import { OPEN_FEDI_PROFILE_EVENT, type FediProfileTarget } from '@/lib/fedi-profile';
import { useAtlasAuth } from './AuthState';

/** The profile someone asked to open (from an author tag anywhere in Atlas); null when none is open. */
export function useFediProfileOpener() {
  const [target, setTarget] = useState<FediProfileTarget | null>(null);
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent<FediProfileTarget>).detail; if (d?.actor || d?.acct) setTarget(d); };
    window.addEventListener(OPEN_FEDI_PROFILE_EVENT, on);
    return () => window.removeEventListener(OPEN_FEDI_PROFILE_EVENT, on);
  }, []);
  return { target, close: () => setTarget(null) };
}

export function useFediProfile(target: FediProfileTarget | null) {
  const read = useServerFn(getFediProfile);
  return useQuery({
    queryKey: ['fedi-profile', target?.actor ?? target?.acct],
    queryFn: () => read({ data: { actor: target?.actor, acct: target?.acct } }),
    enabled: !!target, staleTime: 5 * 60_000,
  });
}

export const FOLLOW_PROBLEM = {
  'not-connected': 'Connect Fedizen to follow people from Atlas.',
  'needs-permission': 'Reconnect Fedizen so Atlas can follow people for you.',
  expired: 'Fedizen ended Atlas’s access. Connect again to follow.',
  unavailable: 'Fedizen couldn’t do that right now. Try again.',
  'not-found': 'Fedizen couldn’t find this account yet.',
  unverified: 'Their server didn’t confirm this handle, so Atlas won’t follow it for you.',
  'rate-limited': 'Fedizen asked Atlas to slow down for a moment. Try again in a minute.',
} as const;

/** Whether this handle is the reader's own Fedizen account (their own profile offers no Follow). */
export function useIsMe(acct: string | undefined) {
  const { user } = useAtlasAuth();
  const statusFn = useServerFn(getFedizenStatus);
  // Same query (key and function) as the rest of Atlas reads Fedizen's connection status with.
  const status = useQuery({ queryKey: ['fedizen-status', user?.id], queryFn: () => statusFn(), enabled: !!user, staleTime: 60_000 });
  const mine = fullAcct(status.data?.handle), theirs = fullAcct(acct);
  return !!mine && !!theirs && mine.toLowerCase() === theirs.toLowerCase();
}

/** Follow state on the reader's Fedizen account, and the toggle. Only for a handle confirmed to be this actor's. */
export function useFediFollow(acct: string | undefined, actor: string | undefined) {
  const { user } = useAtlasAuth();
  const qc = useQueryClient();
  const read = useServerFn(getFediFollow), write = useServerFn(setFediFollow);
  const id = user?.id;
  const q = useQuery({
    queryKey: ['fedi-follow', id, acct, actor],
    queryFn: () => { if (!id || !acct || !actor) throw new Error('Nothing to read.'); return read({ data: { expectedAtlasUserId: id, acct, actor } }); },
    enabled: !!id && !!acct && !!actor, staleTime: 30_000,
  });
  const m = useMutation({
    mutationFn: async (on: boolean) => {
      if (!id || !acct || !actor) return { ok: false as const, error: 'not-connected' as const };
      return write({ data: { expectedAtlasUserId: id, acct, actor, on } });
    },
    onSuccess: (r, on) => {
      if (r.ok) {
        qc.setQueryData(['fedi-follow', id, acct, actor], (old: { canWrite: boolean } | undefined) => ({ canWrite: old?.canWrite ?? true, state: r.state }));
        // The owner follows (or has requested to follow) this creator NOW.
        // Suppress them from Voices in the same UI tick; the server's
        // paginated following read may not include pending requests.
        const normalized = fullAcct(acct)?.toLowerCase();
        if (id && normalized) qc.setQueryData<string[]>(voiceExclusionKey(id), previous => {
          const existing = previous ?? [];
          return on && (r.state === 'following' || r.state === 'requested')
            ? existing.includes(normalized) ? existing : [...existing, normalized]
            : existing.filter(x => x !== normalized);
        });
      }
      void qc.invalidateQueries({ queryKey: ['fedizen-home'] });
      // Re-check all accepted follows; a failed/incomplete refresh must not
      // be interpreted as "follows nobody".
      void qc.invalidateQueries({ queryKey: ['fedizen-followed-handles', id] });
    },
  });
  const state: FollowState | undefined = q.data?.state;
  const error = m.data && !m.data.ok ? FOLLOW_PROBLEM[m.data.error] : m.isError ? FOLLOW_PROBLEM.unavailable : q.data?.error && q.data.error !== 'not-found' ? FOLLOW_PROBLEM[q.data.error] : null;
  return {
    signedIn: !!id, state, canFollow: !!q.data?.canWrite && !!state, busy: m.isPending || q.isLoading,
    toggle: () => m.mutate(state !== 'following' && state !== 'requested'), error,
  };
}

/**
 * A profile's posts as the reader's Fedizen has them (so they can be acted on), merged with the newest ones from the
 * account's own server that Fedizen hasn't received yet (lib/profile-posts). Signed out, not connected, or for a handle
 * its server didn't confirm, only the origin's posts. Older Fedizen pages load as the reader nears the end, and stay
 * cached while the profile is reopened.
 */
export function useProfilePosts(p: FediProfile | undefined, tag?: string | null) {
  const { user } = useAtlasAuth();
  const read = useServerFn(getProfilePosts), readTagged = useServerFn(getFediTaggedPosts);
  // One of their featured hashtags picked: their server's posts with it, and the Fedizen posts already here that use it.
  const tagged = useQuery({
    queryKey: ['fedi-tagged', p?.actor, tag],
    queryFn: () => readTagged({ data: { actor: p!.actor, acct: p!.acct, tag: tag! } }),
    enabled: !!p && !!tag, staleTime: 5 * 60_000,
  });
  const id = user?.id;
  const enabled = !!id && !!p?.acctVerified && p.kind !== 'group';
  const q = useInfiniteQuery({
    queryKey: ['fedizen-account-posts', id, p?.actor],
    queryFn: ({ pageParam }) => read({ data: { expectedAtlasUserId: id!, acct: p!.acct, actor: p!.actor, ...(pageParam ?? {}) } }),
    initialPageParam: undefined as { accountId: string; max: string } | undefined,
    getNextPageParam: last => (last.accountId && last.next && !last.error ? { accountId: last.accountId, max: last.next } : undefined),
    enabled, staleTime: 60_000,
  });
  const pages = q.data?.pages ?? [];
  const fedizen = pages.flatMap(pg => pg.posts);
  const error = pages[0]?.error;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = q;
  const loadMore = useCallback(() => { if (hasNextPage && !isFetchingNextPage) void fetchNextPage(); }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const t = tag?.toLowerCase();
  const uses = (x: { tags?: string[]; paragraphs: string[] }) => !!t && ((x.tags ?? []).some(n => n.toLowerCase() === t) || x.paragraphs.some(par => new RegExp(`(^|[^\\p{L}\\p{N}_])#${t}(?![\\p{L}\\p{N}_])`, 'iu').test(par)));
  const items = t
    ? mergeProfilePosts(enabled && !error ? fedizen.filter(uses) : [], tagged.data?.posts.length ? tagged.data.posts : (p?.posts ?? []).filter(uses), !!q.hasNextPage)
    : mergeProfilePosts(enabled && !error ? fedizen : [], p?.posts ?? [], !!q.hasNextPage);
  return {
    items, loading: (enabled && q.isLoading) || (!!t && tagged.isLoading),
    /** Fedizen couldn't be asked (not connected, not found…): the origin's posts are shown alone. */
    fedizenError: enabled ? error : undefined,
    hasMore: !!q.hasNextPage, loadingMore: q.isFetchingNextPage, moreFailed: !!pages[pages.length - 1]?.error && pages.length > 1,
    loadMore,
  };
}
