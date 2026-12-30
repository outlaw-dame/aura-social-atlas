import {createReadRecovery,viewerReadDegraded,viewerStatus} from '@/lib/fedizen-read-recovery';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { semanticSessionMarker } from '@/lib/semantic/session-fence';
import { useServerFn } from '@tanstack/react-start';
import { getFedizenViewer, getRelayFollows } from '@/lib/fedizen.functions';
import { fedizenIdentityPresentation, fedizenPortraitCacheKey, fedizenPortraitQueryOptions, matchingFedizenPortrait, signedInThroughFedizen } from '@/lib/fedizen-viewer';
import { useAtlasAuth } from './AuthState';

/**
 * The connected Bonfire account is the social-profile authority. Atlas's
 * local profile is internal settings only, not another social identity.
 * Query keys include the Supabase subject and are cleared on account switch.
 */
const viewerRecovery=createReadRecovery([20_000,40_000,80_000,120_000],false,true);
export function useFedizenIdentity() {
  const { user, session } = useAtlasAuth();
  const qc = useQueryClient();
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
  // OIDC on the live Fedizen instance supplies name/username but not picture.
  // Keep only a matching public portrait, in the existing query cache under
  // the exact session and issuer subject. It never becomes a verified viewer.
  const marker = user && session ? semanticSessionMarker(user.id, session.access_token) : null;
  const portraitKey = fedizenPortraitCacheKey(user?.id, marker, user?.identities);
  const portraitQuery = useQuery(fedizenPortraitQueryOptions(portraitKey));
  const portraitOwner = portraitKey?.[1], portraitSession = portraitKey?.[2], portraitSubject = portraitKey?.[3], portraitHandle = portraitKey?.[4];
  const disconnected = status === 'not-connected' || query.data?.connected === false;
  const portrait = viewer ? matchingFedizenPortrait(viewer, portraitKey) : null;
  useEffect(() => {
    if (!portraitOwner || !portraitSession || !portraitSubject || !portraitHandle) return;
    const key = ['fedizen-signin-portrait', portraitOwner, portraitSession, portraitSubject, portraitHandle] as const;
    if (disconnected || (viewer && !portrait)) {
      if (qc.getQueryData(key) !== null) qc.setQueryData(key, null);
    }
    else if (portrait) {
      // A scheduled observer effect must not repopulate a cache withdrawn
      // by disconnect or account replacement before it ran.
      const current = qc.getQueryData<{ connected: boolean; viewer: { handle: string; avatar: string | null } | null }>(['fedizen-viewer', portraitOwner]);
      if (current?.connected && current.viewer && current.viewer.avatar === portrait && current.viewer.handle.toLowerCase() === portraitHandle && qc.getQueryData(key) !== portrait)
        qc.setQueryData(key, portrait);
    }
  }, [qc, portraitOwner, portraitSession, portraitSubject, portraitHandle, disconnected, viewer, portrait]);
  const presentation = fedizenIdentityPresentation(viewer, user?.identities);
  const rememberedPortrait = !viewer && !disconnected && portraitKey && portraitQuery.data
    ? qc.getQueryData<string | null>(portraitKey) ?? null : null;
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
    ...presentation,
    avatar: presentation.avatar ?? rememberedPortrait,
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
