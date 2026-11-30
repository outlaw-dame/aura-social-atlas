import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { followFedizenAccount } from '@/lib/fedizen.functions';
import type { FediPerson } from '@/lib/fedizen-feed';
import { useAtlasAuth } from './AuthState';
import { useFollowedAmong } from './useIntelligence';
import { FOLLOW_PROBLEM } from './useFediProfile';
import { voiceExclusionKey } from '@/lib/voices';
import { revokeOwnerDeviceFeeds } from '@/lib/device-cache-policy';
import { fullAcct } from '@/lib/fedizen-feed';

type Person = FediPerson & { id?: string };

/**
 * Follow someone from Activity: "Follow back" for a new follower, "Follow" for anyone else in a group, as Bluesky and
 * Mastodon's apps offer in a follow notification. Whether you already follow them comes from Fedizen's relationships
 * (useFollowedAmong, batched with every other check); the button only shows once that's known.
 */
export function useFollowBack(p: Person) {
  const { user } = useAtlasAuth();
  const qc = useQueryClient();
  const write = useServerFn(followFedizenAccount);
  const known = useFollowedAmong(p.id ? [p.id] : []);
  const [state, setState] = useState<{
    ownerId: string; accountId: string; acct?: string; value: 'following' | 'requested' | 'none';
  } | null>(null);
  const visibleTarget = useRef({ ownerId: user?.id, accountId: p.id, acct: p.acct });
  visibleTarget.current = { ownerId: user?.id, accountId: p.id, acct: p.acct };
  // React Query callbacks can run after a different Atlas user signs in.
  // Capture the original owner and target as mutation variables, not values
  // from whatever account happens to be visible on completion.
  type FollowBackRequest = { ownerId: string; accountId: string; acct?: string; on: boolean };
  const m = useMutation({
    mutationFn: ({ ownerId, accountId, on }: FollowBackRequest) =>
      write({ data: { expectedAtlasUserId: ownerId, accountId, on } }),
    onSuccess: (r, { ownerId, accountId, acct, on }) => {
      if (!r.ok) return;
      if (visibleTarget.current.ownerId === ownerId && visibleTarget.current.accountId === accountId &&
        visibleTarget.current.acct === acct) setState({ ownerId, accountId, acct, value: r.state });
      const normalized = fullAcct(acct)?.toLowerCase();
      if (normalized) qc.setQueryData<string[]>(voiceExclusionKey(ownerId), previous => {
        const current = previous ?? [];
        return on && (r.state === 'following' || r.state === 'requested')
          ? current.includes(normalized) ? current : [...current, normalized]
          : current.filter(v => v !== normalized);
      });
      void qc.invalidateQueries({ queryKey: ['fedizen-followed-handles', ownerId] });
      // A follow/unfollow changes the owner's authorized Home source graph.
      // Invalidating only the first page preserves older/native pages and
      // could resurface an unfollowed author's cards. Fence the exact owner,
      // including a response which completed after another account signed in.
      void revokeOwnerDeviceFeeds(qc, ownerId);
      void qc.invalidateQueries({ queryKey: ['fedi-follow', ownerId, acct] });
    },
  });
  // A previous row's or account's async result must never briefly show on
  // the new row, including between render and the next React effect.
  const now = (state && state.ownerId === user?.id && state.accountId === p.id && state.acct === p.acct
    ? state.value : null) ?? (p.id && known.has(p.id) ? 'following' : 'none');
  const activeMutation = m.variables?.ownerId === user?.id && m.variables?.accountId === p.id &&
    m.variables?.acct === p.acct;
  const error = activeMutation && m.data && !m.data.ok ? FOLLOW_PROBLEM[m.data.error] :
    activeMutation && m.isError ? FOLLOW_PROBLEM.unavailable : null;
  return {
    can: !!user && !!p.id, state: now, busy: !!activeMutation && m.isPending, error,
    toggle: () => {
      if (user?.id && p.id) m.mutate({
        ownerId: user.id, accountId: p.id, acct: p.acct, on: now === 'none',
      });
    },
  };
}
