/**
 * Temporarily broken federated image URLs. The URL cache is shared across all
 * components; the actor-scoped bounded recovery history is shared across all
 * rows of the same account. Neither a failed GET nor its consequence is a
 * permanent assertion about the remote author.
 *
 * Client-only memory. No tokens, response bodies or account-wide lookups.
 */
export const FAILED_AVATAR_TTL_MS = 5 * 60_000;
export const MAX_FAILED_AVATARS = 500;
export const NO_FAILED_AVATARS: readonly string[] = [];
const MAX_ATTEMPTS_PER_ACTOR = 3;
const failed = new Map<string, number>();
const failedByActor = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
export const subscribeAvatarFailures = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function avatarUsable(url: string | undefined, now = Date.now()): url is string {
  if (!url) return false;
  const expiry = failed.get(url);
  if (expiry === undefined) return true;
  if (now < expiry) return false;
  failed.delete(url);
  return true;
}

/** Stable snapshot for React useSyncExternalStore. Existing snapshot arrays
 * are reused until the actual effective failed set changes. */
export function failedAvatarUrlsForActor(actor: string | undefined, now = Date.now()): readonly string[] {
  if (!actor) return NO_FAILED_AVATARS;
  const urls = failedByActor.get(actor);
  if (!urls) return NO_FAILED_AVATARS;
  const current = urls.filter(url => !avatarUsable(url, now));
  if (current.length === urls.length) return urls;
  if (!current.length) {
    failedByActor.delete(actor);
    return NO_FAILED_AVATARS;
  }
  failedByActor.set(actor, current);
  return current;
}

export function noteFailedAvatar(url: string, now = Date.now()): void {
  if (!url) return;
  failed.delete(url);
  while (failed.size >= MAX_FAILED_AVATARS) failed.delete(failed.keys().next().value as string);
  failed.set(url, now + FAILED_AVATAR_TTL_MS);
  emit();
}

/** A failed URL can be observed by many feed rows. Store it before notifying,
 * so every subscriber immediately sees the same account's bounded history. */
export function noteFailedActorAvatar(actor: string | undefined, url: string, now = Date.now()): void {
  if (actor && url) {
    const prior = failedAvatarUrlsForActor(actor, now);
    const next = [...prior.filter(value => value !== url), url].slice(-MAX_ATTEMPTS_PER_ACTOR);
    if (failedByActor.size >= MAX_FAILED_AVATARS && !failedByActor.has(actor))
      failedByActor.delete(failedByActor.keys().next().value as string);
    failedByActor.set(actor, next);
  }
  noteFailedAvatar(url, now);
}

/** Test seam; does not affect HTTP caches or persisted server lookups. */
export function _resetFailedAvatarsForTests(): void {
  failed.clear();
  failedByActor.clear();
  emit();
}
