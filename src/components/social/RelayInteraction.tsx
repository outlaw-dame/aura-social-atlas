import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { Button } from '@/components/ui/button';
import { getFedizenRelayActionTarget } from '@/lib/fedizen.functions';
import type { FedizenPost } from '@/lib/fedizen-feed';
import type { RelayActionCandidate } from '@/lib/relay-action-target';
import { openPost } from '@/lib/open-post';
import { useVerifiedDiscoveryItems, type VerifiedDiscoverySubject } from './useVisibleItems';

export const relayInteractionsEnabled = () => import.meta.env.VITE_ATLAS_RELAY_ACTION_TARGET_READ === 'enabled';

/** Mounted only after an explicit request for a currently visible gateway
 * record. The provider can have a newer version of the text, so screen the
 * returned content as well as the original relay card before navigation. */
export function RelayInteraction({ ownerId, candidate, onClose, onOpen }: {
  ownerId: string; candidate: RelayActionCandidate; onClose: () => void; onOpen?: (id: string) => void;
}) {
  const read = useServerFn(getFedizenRelayActionTarget);
  const target = useQuery({
    queryKey: ['relay-action-target', ownerId, candidate.objectId, candidate.actorId, candidate.handle],
    queryFn: () => read({ data: { expectedAtlasUserId: ownerId, ...candidate } }),
    staleTime: 0, gcTime: 0, retry: false, refetchOnWindowFocus: 'always',
  });
  const post = target.isSuccess && !target.isFetching ? target.data.post : null;
  const items = useMemo(() => post ? [post] : [], [post]);
  const subject = useCallback((p: FedizenPost): VerifiedDiscoverySubject => ({
    ...p, id: `relay-action:${p.statusId}`, handle: candidate.handle,
    sourceComplete: !!p.statusId && !!p.authorId && p.visibility === 'public',
    sources: [{ handle: candidate.handle, actorUrl: candidate.actorId, id: p.authorId }],
  }), [candidate.handle, candidate.actorId]);
  const visible = useVerifiedDiscoveryItems(items, subject);
  const cleared = visible.shown[0];
  const statusId = cleared?.statusId;
  const checking = target.isFetching || (!!post && visible.status === 'checking');
  return <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
    {statusId && !checking ?
      <Button type="button" size="sm" variant="outline" onClick={() => {
        // No stale provider post seed: the ordinary owner-scoped thread
        // route fetches current content and supplies its existing actions.
        if (onOpen) onOpen(statusId);
        else openPost({ statusId });
        onClose();
      }}>Open conversation in Atlas</Button> :
      <span role="status">{checking ? 'Checking the original post…' :
        post ? 'This post has not passed current moderation checks.' :
        target.data?.error === 'not-found' ? 'Fedizen could not verify this post. Open the original instead.' :
        'Fedizen interactions are temporarily unavailable.'}</span>}
    {!checking && !cleared && <Button type="button" size="sm" variant="link" onClick={() => { visible.retry(); void target.refetch(); }}>Retry</Button>}
    <Button type="button" size="sm" variant="ghost" onClick={onClose}>Close</Button>
  </div>;
}
