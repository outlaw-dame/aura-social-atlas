import { useCallback, useMemo } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getMyActivity } from '@/lib/fedizen.functions';
import { getMyGroups } from '@/lib/groups.functions';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { postHasMedia, showInActivity, type ActivityFilter } from './profile-sections';
import { useAtlasAuth } from './AuthState';

/** Your own posts, quote posts, replies and boosts on Fedizen, newest first, 20 a page (getMyActivity). */
export function useMyActivity(enabled: boolean, filter: ActivityFilter | 'media') {
  const { user } = useAtlasAuth();
  const read = useServerFn(getMyActivity);
  const id = user?.id;
  const q = useInfiniteQuery({
    queryKey: ['fedizen-my-activity', id],
    queryFn: async ({ pageParam }) => {
      const r = await read({ data: { expectedAtlasUserId: id!, ...(pageParam ?? {}) } });
      // An older page that fails is thrown, not kept as a page: the cursor stays, so "Try again" asks for it again.
      if (pageParam && r.error) throw new Error(r.error);
      return r;
    },
    initialPageParam: undefined as { accountId: string; max: string } | undefined,
    getNextPageParam: last => (last.accountId && last.next && !last.error ? { accountId: last.accountId, max: last.next } : undefined),
    enabled: enabled && !!id, staleTime: 60_000, retry: false,
  });
  const pages = q.data?.pages ?? [];
  const all = useMemo(() => {
    const seen = new Set<string>();
    return pages.flatMap(pg => pg.posts).filter(p => !seen.has(p.id) && !!seen.add(p.id));
  }, [pages]);
  const posts: FedizenPost[] = useMemo(() => all.filter(p => (filter === 'media' ? postHasMedia(p) && !p.boostedBy : showInActivity(p, filter))), [all, filter]);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = q;
  const loadMore = useCallback(() => { if (hasNextPage && !isFetchingNextPage) void fetchNextPage(); }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  return {
    posts, loading: q.isLoading, error: pages[0]?.error ?? (q.isError && !pages.length ? 'unavailable' as const : undefined),
    hasMore: !!hasNextPage, loadingMore: isFetchingNextPage, moreFailed: q.isFetchNextPageError,
    loadMore, retry: () => void q.refetch(),
  };
}

/** The groups you've joined on Fedizen (getMyGroups). */
export function useMyGroups(enabled: boolean) {
  const { user } = useAtlasAuth();
  const read = useServerFn(getMyGroups);
  return useQuery({
    queryKey: ['fedizen-my-groups', user?.id],
    queryFn: () => read({ data: { expectedAtlasUserId: user!.id } }),
    enabled: enabled && !!user, staleTime: 5 * 60_000, retry: false,
  });
}
