import { useEffect } from 'react';
import { snapshotOf, writeHomeSnapshot, type HomeSnapshot, type HomeSource } from '@/lib/home-snapshot';

/**
 * Keeps Home as shown on this device (lib/home-snapshot), a moment after it settles, so a refresh opens on it. Only
 * Home read from Fedizen in this visit (not the kept copy alone), connected and without an error, under the Atlas user
 * and Fedizen account that read it.
 */
export function useKeepHome(uid: string | undefined, home: { connected: boolean; accountHandle: string | null; error?: unknown; restored?: true } | undefined,
  source: HomeSource, posts: readonly import('@/lib/fedizen-feed').FedizenPost[], enabled: boolean, profile?: HomeSnapshot['profile']) {
  const account = home?.accountHandle;
  const ok = enabled && !!uid && !!home?.connected && !home.error && !home.restored && !!account && posts.length > 0;
  useEffect(() => {
    if (!ok) return;
    const t = setTimeout(() => writeHomeSnapshot(snapshotOf(uid!, account!, source, posts, profile)), 1_500);
    return () => clearTimeout(t);
  }, [ok, uid, account, source, posts, profile]);
}
