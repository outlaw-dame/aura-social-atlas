/**
 * A temporarily broken image URL is a network observation, not a permanent
 * property of the account. A short, bounded negative cache avoids trying the
 * same dead image in every row while allowing recovery after an avatar update.
 *
 * No usernames, account IDs, bearer tokens or remote response bodies are kept.
 */
export const FAILED_AVATAR_TTL_MS = 5 * 60_000;
export const MAX_FAILED_AVATARS = 500;
const failed = new Map<string, number>();

export function avatarUsable(url: string | undefined, now = Date.now()): url is string {
  if (!url) return false;
  const expiry = failed.get(url);
  if (expiry === undefined) return true;
  if (now < expiry) return false;
  failed.delete(url);
  return true;
}

export function noteFailedAvatar(url: string, now = Date.now()): void {
  if (!url) return;
  failed.delete(url);
  while (failed.size >= MAX_FAILED_AVATARS) failed.delete(failed.keys().next().value as string);
  failed.set(url, now + FAILED_AVATAR_TTL_MS);
}

/** Test seam; does not affect HTTP caches or persisted server lookups. */
export function _resetFailedAvatarsForTests(): void { failed.clear(); }
