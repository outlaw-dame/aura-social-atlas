import {createReadRecovery,viewerReadDegraded,viewerStatus} from '@/lib/fedizen-read-recovery';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getFedizenViewer, getRelayFollows } from '@/lib/fedizen.functions';
import { fedizenIdentityPresentation, signedInThroughFedizen } from '@/lib/fedizen-viewer';
import { useAtlasAuth } from './AuthState';

/**
 * The connected Bonfire account is the social-profile authority. Atlas's
 * local profile is internal settings only, not another social identity.
 * Query keys include the Supabase subject and are cleared on account switch.
 */
const viewerRecovery=createReadRecovery([20_000,40_000,80_000,120_000],false,true);
export function useFedizenIdentity() {
  const { user } = useAtlasAuth();
  const viewerFn = useServerFn(getFedizenViewer);
  const query = useQuery({
    queryKey: ['fedizen-viewer', user?.id],
    queryFn: async () => {
      if (!user) throw new Error('Atlas session unavailable');
      return viewerFn({ data: { expectedAtlasUserId: user.id } });
    },
    enabled: !!user,
    staleTime: q => viewerReadDegraded(q.state)?0:90_000,
    retry: false,
    refetchInterval: q => viewerRecovery(q,viewerReadDegraded(q.state)),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: q => viewerReadDegraded(q.state)?'always':true,
    refetchOnReconnect: true,
  });
  const viewer = query.isSuccess ? query.data?.viewer ?? null : null;
  const status=viewerStatus(query);
  // FediBuzz relays the account follows (hashtags' relays, followed behind the scenes): plumbing, not people, so the
  // following count Atlas shows leaves them out (src/lib/fedibuzz-follows.server.ts).
  const relaysFn = useServerFn(getRelayFollows);
  const relays = useQuery({
    queryKey: ['fedizen-relay-follows', user?.id],
    queryFn: () => relaysFn({ data: { expectedAtlasUserId: user!.id } }),
    enabled: !!user && !!viewer, staleTime: 10 * 60_000, retry: false,
  });
  const relayCount = relays.data?.count ?? 0;
  const isFedizen = signedInThroughFedizen(user) || !!viewer || query.data?.connected === true;
  return {
    viewer,
    isFedizen,
    connected: query.data?.connected === true,
    ...fedizenIdentityPresentation(viewer, user?.identities),
    status,
    checking:query.isFetching,
    counts: viewer ? {
      followers: viewer.followers,
      following: viewer.following === null ? null : Math.max(0, viewer.following - relayCount),
      posts: viewer.posts,
    } : null,
    refresh: () => query.refetch({cancelRefetch:false}),
  };
}
