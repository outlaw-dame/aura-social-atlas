import type { FedizenNotice, FedizenPost } from './fedizen-feed';

/**
 * Each person's last good Home, kept briefly on Atlas's server so a Home asked for while Fedizen isn't answering still
 * shows posts (stale-if-error, as proxy caches serve a stale copy when the origin fails): marked with when it was
 * read, so the page says how old it is. Kept in memory only, per Atlas user, never shared between people, never
 * written anywhere; gone on restart. A disconnect forgets it (forgetHome).
 */
export const KEEP_MS = 30 * 60_000;
const MAX_PEOPLE = 500;
type Kept = { at: number; posts: FedizenPost[]; notices: FedizenNotice[]; next?: string };
const kept = new Map<string, Kept>();

export function keepHome(userId: string, home: Omit<Kept, 'at'>, now = Date.now()) {
  if (!home.posts.length) return;
  kept.delete(userId);
  kept.set(userId, { at: now, ...home });
  while (kept.size > MAX_PEOPLE) kept.delete(kept.keys().next().value as string);
}

/** The Home kept for this person, if it's recent enough to show. */
export function keptHome(userId: string, now = Date.now()): Kept | null {
  const k = kept.get(userId);
  if (!k) return null;
  if (now - k.at > KEEP_MS) { kept.delete(userId); return null; }
  return k;
}

export function forgetHome(userId: string) { kept.delete(userId); }
export function _clearKeptHomes() { kept.clear(); }
