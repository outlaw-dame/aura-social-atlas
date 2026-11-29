import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getActorAvatar } from '@/lib/fedi-profile.functions';
import { isPlaceholderAvatar } from '@/lib/fedizen-feed';
import { isPublicHttpsUrl } from '@/lib/article-author';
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
  const [failure, setFailure] = useState<{ actor: string; urls: string[] } | null>(null);
  const read = useServerFn(getActorAvatar);
  const source = isPublicHttpsUrl(avatar) && !isPlaceholderAvatar(avatar) ? avatar : undefined;
  const failedUrls = failure && failure.actor === actor ? failure.urls : [];
  const needFresh = !avatarUsable(source) && !!actor && actor.startsWith('https://') && !!user && failedUrls.length < 3;
  const fresh = useQuery({
    queryKey: ['actor-avatar', actor, ...failedUrls],
    queryFn: () => read({ data: { actor: actor!, ...(failedUrls.length ? { failedUrls } : {}) } }),
    // Bounded per-actor failure history prevents cycling back to previously
    // rejected images (cached actor icon, static and animated origin avatars).
    enabled: needFresh, staleTime: 2 * 60_000, retry: false, refetchOnWindowFocus: false,
  });
  const src = [source, fresh.data?.avatar ?? undefined].find(u => avatarUsable(u));
  return { src, onError: () => {
    if (!src) return;
    noteFailedAvatar(src);
    setFailure(previous => {
      const urls = previous && previous.actor === actor ? previous.urls : [];
      return { actor: actor ?? '', urls: urls.includes(src) ? urls : [...urls, src].slice(0, 3) };
    });
    setFailures(n => n + 1);
  } };
}
