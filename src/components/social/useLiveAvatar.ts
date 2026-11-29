import { useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getActorAvatar } from '@/lib/fedi-profile.functions';
import { isPlaceholderAvatar } from '@/lib/fedizen-feed';
import { isPublicHttpsUrl } from '@/lib/article-author';
import {
  avatarUsable, failedAvatarUrlsForActor, NO_FAILED_AVATARS,
  noteFailedActorAvatar, subscribeAvatarFailures,
} from '@/lib/avatar-health';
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
  // A post can contain an avatar but no actor. Its failed URL still needs
  // a local render to show the initial; no actor-scoped snapshot can change.
  const [, rerenderWithoutActor] = useState(0);
  const read = useServerFn(getActorAvatar);
  const source = isPublicHttpsUrl(avatar) && !isPlaceholderAvatar(avatar) ? avatar : undefined;
  // All feed cards for this actor need the SAME failure history; a new row
  // must not re-request a cached image another row already proved broken.
  const rejected = useSyncExternalStore(
    subscribeAvatarFailures,
    () => failedAvatarUrlsForActor(actor),
    () => NO_FAILED_AVATARS,
  );
  // The URL cache is global. Seed actor recovery from the failed source even
  // when the first failed image was observed in a different component.
  const missingSource = source && !avatarUsable(source) && !rejected.includes(source) ? source : undefined;
  const failedUrls = missingSource ? [...rejected, missingSource].slice(-3) : rejected;
  const needFresh = !avatarUsable(source) && !!actor && actor.startsWith('https://') && !!user && failedUrls.length < 3;
  const fresh = useQuery({
    queryKey: ['actor-avatar', actor, ...failedUrls],
    queryFn: () => read({ data: { actor: actor!, ...(failedUrls.length ? { failedUrls: [...failedUrls] } : {}) } }),
    // Bound per-account attempts; after three distinct failed candidates,
    // show the initial instead of replaying the same requests indefinitely.
    enabled: needFresh, staleTime: 2 * 60_000, retry: false, refetchOnWindowFocus: false,
  });
  const src = [source, fresh.data?.avatar ?? undefined].find(u => avatarUsable(u));
  return { src, onError: () => {
    if (!src) return;
    noteFailedActorAvatar(actor, src);
    if (!actor) rerenderWithoutActor(n => n + 1);
  } };
}
