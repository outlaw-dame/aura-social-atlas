import { useCallback } from 'react';
import { useServerFn } from '@tanstack/react-start';
import { getFedizenPostAudience } from '@/lib/fedizen.functions';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { canReplyTo } from '@/lib/post-actions';
import { useAtlasAuth } from './AuthState';
import { LIBRARY_PROBLEM } from './useFedizenLibrary';

type Visibility = NonNullable<FedizenPost['visibility']>;
export type AudienceResult = { ok: true; post: FedizenPost } | { ok: false; message: string };

export const AUDIENCE_GONE = 'That post isn’t on Fedizen any more, or you can’t see it now.';
export const AUDIENCE_UNREAD = 'Fedizen couldn’t say just now who can see that post. Try again in a moment.';

/** Answers read this session, per person: a second tap on the same post doesn't ask Fedizen again for 5 minutes. */
const seen = new Map<string, { visibility: Visibility; at: number }>();
const TTL_MS = 5 * 60_000;

/**
 * Who may see a post, as Mastodon apps always know it: from the card when Fedizen sent it with the post, otherwise read
 * from Fedizen when Reply or Boost is tapped (getFedizenPostAudience: a fresh read as the reader). Nothing is guessed:
 * a post whose audience can't be read now isn't answered or boosted, and the server checks again before either.
 */
export function usePostAudience() {
  const { user } = useAtlasAuth();
  const read = useServerFn(getFedizenPostAudience);
  const uid = user?.id;
  return useCallback(async (p: FedizenPost): Promise<AudienceResult> => {
    if (canReplyTo(p)) return { ok: true, post: p };
    if (!uid || !p.statusId) return { ok: false, message: LIBRARY_PROBLEM['not-connected'] };
    const key = `${uid}:${p.statusId}`;
    const hit = seen.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return { ok: true, post: { ...p, visibility: hit.visibility } };
    const r = await read({ data: { expectedAtlasUserId: uid, statusId: p.statusId } })
      .catch(() => ({ ok: false as const, error: 'unavailable' as const }));
    if (!r.ok) {
      seen.delete(key);
      return { ok: false, message: r.error === 'not-found' ? AUDIENCE_GONE : r.error === 'audience-unknown' ? AUDIENCE_UNREAD : LIBRARY_PROBLEM[r.error] };
    }
    if (seen.size > 500) seen.clear();
    seen.set(key, { visibility: r.visibility, at: Date.now() });
    return { ok: true, post: { ...p, visibility: r.visibility } };
  }, [uid, read]);
}

export const _audienceCacheForTests = seen;
