import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { useAtlasAuth } from './AuthState';
import { useStrictSpotlightFilters } from './useIntelligence';
import { useHiddenAccounts } from './useVisibleItems';
import { getSpotlight, getSpotlightTrends, getViewerSpotlight } from '@/lib/spotlight.functions';
import type { SpotlightItem } from '@/lib/spotlight';
import { selectModeratedSpotlight, spotlightFilterPost, spotlightInitialLoading } from '@/lib/spotlight-curation';

/** Both Atlas desktop and phone reuse ONE owner-bound moderation snapshot
 * returned atomically with the sampled federated content. No public cache may
 * contain a user policy or private bearer; moderator failure means zero cards.
 */
export function useCuratedSpotlight(): {
  items: SpotlightItem[];
  loading: boolean;
  unavailable: boolean;
  checking: boolean;
  screeningUnavailable: boolean;
  sourcesUnavailable: boolean;
  coverageLimited: boolean;
  refresh: () => void;
} {
  const { user } = useAtlasAuth();
  const viewerFn = useServerFn(getViewerSpotlight);
  const identity = user?.id;
  // Share the existing owner query with Articles, Voices and relay discovery.
  // Public candidates do not need to wait for personalized timeline enrichment.
  const owner = useHiddenAccounts();

  const shared = useQuery({
    queryKey: ['spotlight'],
    queryFn: () => getSpotlight(),
    enabled: !!identity,
    staleTime: 5 * 60_000,
  });
  const trends = useQuery({
    queryKey: ['spotlight-trends'],
    queryFn: () => getSpotlightTrends(),
    enabled: !!identity,
    // Fedizen caches trending links much longer than its personalized feed.
    // This optional source must never block local articles or owner policy.
    staleTime: 10 * 60_000,
    refetchInterval: 10 * 60_000,
    refetchOnWindowFocus: false,
  });
  const viewer = useQuery({
    queryKey: ['spotlight-viewer', identity],
    queryFn: () => {
      if (!identity) throw new Error('No active Atlas session');
      return viewerFn({ data: { expectedAtlasUserId: identity } });
    },
    enabled: !!identity, staleTime: 30_000, retry: false,
    refetchOnWindowFocus: 'always', refetchInterval: q => q.state.data && !q.state.data.moderation && q.state.dataUpdateCount < 4 ? 30_000 * 2 ** Math.max(0, q.state.dataUpdateCount - 1) : 2 * 60_000, refetchIntervalInBackground: false,
  });

  // Continue using the last *successfully validated* owner-scoped policy
  // during ordinary background refreshes. Local block/mute writes immediately
  // clear this query's policy in useFedizenLibrary/useOwnPosts; a failed read
  // or changed account still fails closed. Never share policies across users.
  const policy = owner.status === 'ready' ? owner.policy : undefined;
  const candidates = useMemo(() => {
    if (!identity || !policy) return [];
    const base = [...(trends.data?.items ?? []), ...(shared.data?.items ?? [])];
    return selectModeratedSpotlight(base, !viewer.isError && viewer.data?.moderation ? viewer.data.items : [], policy);
  }, [identity, policy, trends.data, shared.data, viewer.data, viewer.isError]);
  const filterable = useMemo(() => candidates.map(spotlightFilterPost), [candidates]);
  const screening = useStrictSpotlightFilters(filterable);
  const items = useMemo(() => candidates.filter(item => screening.cleared.has(item.id)), [candidates, screening]);
  const unavailable = !identity || owner.status === 'unavailable' || (owner.status === 'ready' && !policy);
  return {
    items,
    // Initial owner policy and public Articles may be essential, but trending
    // is strictly optional and can be absent/slow without prolonging loading.
    loading: spotlightInitialLoading({
      signedIn: !!identity, hasItems: items.length > 0, moderationUnavailable: unavailable,
      viewerPending: owner.status === 'checking' || (!viewer.data && viewer.isPending),
      articlesPending: !shared.data && shared.isPending,
    }),
    unavailable,
    sourcesUnavailable: !!(viewer.isError || (viewer.data && !viewer.data.moderation) || shared.isError || shared.data?.sourceUnavailable || trends.isError || viewer.data?.sourceUnavailable),
    coverageLimited: policy?.domainCoverage === 'unavailable',
    refresh: () => { owner.retry(); void viewer.refetch(); void shared.refetch(); void trends.refetch(); },
    checking: screening.checking && !items.length,
    screeningUnavailable: screening.unavailable && !items.length,
  };
}
