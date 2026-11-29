import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getActorAvatar } from '@/lib/fedi-profile.functions';
import { isPlaceholderAvatar } from '@/lib/fedizen-feed';
import { avatarUsable, noteFailedAvatar } from '@/lib/avatar-health';
import { useAtlasAuth } from './AuthState';

/**
 * An account's avatar that recovers when Fedizen's copy is missing or gone: servers move or delete old pictures and
 * Fedizen keeps the old address, and for some remote accounts (Lemmy users, often) Fedizen never stored one and sends
 * its placeholder, which Atlas drops. Either way the account's current picture is read from its actor (once per
 * account, shared by every row through the query cache); when that fails too, or there is none, `src` is undefined
 * and the caller shows the initial.
 */
export function useLiveAvatar(avatar: string | undefined, actor: string | undefined) {
  const { user } = useAtlasAuth();
  const [, setFailures] = useState(0);
  const [lastFailure, setLastFailure] = useState<{ actor: string; url: string; attempts: number } | null>(null);
  const read = useServerFn(getActorAvatar);
  const source = !isPlaceholderAvatar(avatar) ? avatar : undefined;
  const attempts = lastFailure && lastFailure.actor === actor ? lastFailure.attempts : 0;
  const failedUrl = lastFailure && lastFailure.actor === actor ? lastFailure.url : undefined;
  const needFresh = !avatarUsable(source) && !!actor && actor.startsWith('https://') && !!user && attempts < 3;
  const fresh = useQuery({
    queryKey: ['actor-avatar', actor, failedUrl],
    queryFn: () => read({ data: { actor: actor!, ...(failedUrl ? { failedUrl } : {}) } }),
    // Each genuinely failed URL may warrant a different verified replacement.
    // Two retries at most, never an unbounded browser/server refetch loop.
    enabled: needFresh, staleTime: 2 * 60_000, retry: false, refetchOnWindowFocus: false,
  });
  const src = [source, fresh.data?.avatar ?? undefined].find(u => avatarUsable(u));
  return { src, onError: () => {
    if (!src) return;
    noteFailedAvatar(src);
    setLastFailure(previous => ({ actor: actor ?? '', url: src,
      attempts: (previous && previous.actor === actor ? previous.attempts : 0) + 1 }));
    setFailures(n => n + 1);
  } };
}
