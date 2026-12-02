/**
 * Home as it was last shown, kept on this device so a refresh (or reopening Atlas) shows it at once — the way Bluesky's
 * Following feed (social-app src/features/followingV2: its newest 3 pages, at most 1 MB, per account, dropped on an app
 * update), Ice Cubes (up to 800 posts per account in SQLite) and Tusky (Room) keep theirs — and then checks it against
 * Fedizen straight away.
 *
 * Every post here came from Fedizen as this person: its audience is Fedizen's own (the API sends `visibility` with each
 * status), so Reply, Boost and Quote work on it as on any card, and the server checks again before acting.
 *
 * What changed since it was kept is settled by `verifyView` as Fedizen's pages arrive, without moving what's being read:
 *  - a kept post Fedizen sends again takes Fedizen's copy (edits, counts, who boosted);
 *  - a kept post inside the stretch Fedizen has answered for, but missing from it, is gone (deleted, blocked, muted,
 *    audience narrowed): it leaves the list;
 *  - posts newer than the kept top wait behind "N new posts", as live ones do;
 *  - kept posts older than what Fedizen has answered for so far stay, and older pages are read to check them.
 * Kept per Atlas user and Fedizen account; forgotten on disconnecting, signing out, switching account (clearHomeCache)
 * and when the shape changes (VERSION).
 */
import type { FedizenPost } from './fedizen-feed';

export const SNAPSHOT_VERSION = 2;
/** Bluesky keeps three pages of its Following feed; Fedizen's pages are 20 posts. */
export const SNAPSHOT_MAX_POSTS = 60;
export const SNAPSHOT_MAX_BYTES = 1_000_000;
/** Older than a week, it's not what the person left: Home opens on Fedizen's answer instead. */
export const SNAPSHOT_MAX_AGE = 7 * 24 * 3_600_000;

export type HomeSource = 'rest' | 'native';
export type HomeSnapshot = {
  v: typeof SNAPSHOT_VERSION;
  uid: string;
  /** The Fedizen account it was read as (FedizenHome.accountHandle). */
  account: string;
  source: HomeSource;
  savedAt: number;
  posts: FedizenPost[];
  /** Native Home's own profile card (public fields only). */
  profile?: Record<string, unknown> | null;
};

const KEY = (uid: string) => `atlas-home-snapshot:${uid}`;

export function readHomeSnapshot(uid: string, now = Date.now()): HomeSnapshot | null {
  try {
    const raw = localStorage.getItem(KEY(uid));
    if (!raw) return null;
    const s = JSON.parse(raw) as HomeSnapshot;
    if (s?.v !== SNAPSHOT_VERSION || s.uid !== uid || typeof s.account !== 'string' || !s.account ||
        (s.source !== 'rest' && s.source !== 'native') || !Array.isArray(s.posts) || !s.posts.length ||
        typeof s.savedAt !== 'number' || s.savedAt > now || now - s.savedAt > SNAPSHOT_MAX_AGE) return null;
    return s;
  } catch { return null; }
}

/** The newest posts shown, within the size limits; placeholders and posts not on Fedizen are left out. */
export function snapshotOf(uid: string, account: string, source: HomeSource, posts: readonly FedizenPost[], profile?: HomeSnapshot['profile'], now = Date.now()): HomeSnapshot | null {
  let keep = posts.filter(p => !p.tombstone && !p.notOnFedizen).slice(0, SNAPSHOT_MAX_POSTS);
  while (keep.length) {
    const s: HomeSnapshot = { v: SNAPSHOT_VERSION, uid, account, source, savedAt: now, posts: keep, ...(profile ? { profile } : {}) };
    if (JSON.stringify(s).length <= SNAPSHOT_MAX_BYTES) return s;
    keep = keep.slice(0, Math.floor(keep.length / 2));
  }
  return null;
}

export function writeHomeSnapshot(s: HomeSnapshot | null) {
  if (!s) return;
  try { localStorage.setItem(KEY(s.uid), JSON.stringify(s)); } catch { /* storage full or unavailable: Home just loads as before */ }
}

export function clearHomeSnapshot(uid: string) {
  try { localStorage.removeItem(KEY(uid)); } catch { /* nothing to clear */ }
}

export type VerifiedView = {
  /** What to show: the kept list brought up to date, in its own order. */
  posts: FedizenPost[];
  /** Posts Fedizen has that are newer than the kept top: they wait behind "N new posts". */
  held: FedizenPost[];
  /** Kept posts below what Fedizen has answered for so far (still to be checked by an older page). */
  unchecked: number;
  /** Their ids: shown, but not kept again until Fedizen has answered for them. */
  uncheckedIds: string[];
  /** None of Fedizen's posts overlap the kept ones: what's in between wasn't read. */
  gap: boolean;
};

/**
 * The kept list checked against what Fedizen has sent so far (`fresh`: its pages, newest first, in its order).
 * `complete`: Fedizen has no older page, so every kept post has been answered for.
 */
export function verifyView(kept: readonly FedizenPost[], fresh: readonly FedizenPost[], o: { complete: boolean }): VerifiedView {
  // Fedizen answered for all of Home and sent nothing: none of the kept posts is there any more.
  if (!fresh.length) return o.complete ? { posts: [], held: [], unchecked: 0, uncheckedIds: [], gap: false } : { posts: [...kept], held: [], unchecked: kept.length, uncheckedIds: kept.map(p => p.id), gap: false };
  const freshAt = new Map(fresh.map((p, i) => [p.id, i]));
  const keptIds = new Set(kept.map(p => p.id));
  // The newest of Fedizen's posts that the kept list also has: everything Fedizen sent above it is newer.
  const firstShared = fresh.findIndex(p => keptIds.has(p.id));
  if (firstShared < 0) {
    // No overlap: either the kept list is older than one page of Home, or all of it is gone. When Fedizen has sent
    // everything it has (complete), none of it is there any more.
    return o.complete
      ? { posts: [], held: [...fresh], unchecked: 0, uncheckedIds: [], gap: false }
      : { posts: [...kept], held: [...fresh], unchecked: kept.length, uncheckedIds: kept.map(p => p.id), gap: true };
  }
  const held = fresh.slice(0, firstShared);
  // How far down the kept list Fedizen has answered for: up to its last kept post that Fedizen also sent.
  let covered = -1;
  for (let i = kept.length - 1; i >= 0; i--) if (freshAt.has(kept[i]!.id)) { covered = i; break; }
  // Only a kept post Fedizen sent again proves how far it answered: a post of its own below that one doesn't (it may
  // belong between two kept ones). The rest is checked by the next page, or settled when Home has no more pages.
  if (o.complete) covered = kept.length - 1;
  const out: FedizenPost[] = [];
  for (let i = 0; i < kept.length; i++) {
    const p = kept[i]!;
    const at = freshAt.get(p.id);
    if (at !== undefined) out.push(fresh[at]!);
    else if (i > covered) out.push(p); // not answered for yet
    // else: inside what Fedizen answered for and not there: gone.
  }
  // Fedizen's posts below the first shared one that the kept list lacks: placed after the post Fedizen has before them.
  const placed = new Set(out.map(p => p.id));
  for (let i = firstShared + 1; i < fresh.length; i++) {
    const p = fresh[i]!;
    if (placed.has(p.id)) continue;
    const before = fresh[i - 1]!.id;
    const at = out.findIndex(q => q.id === before);
    if (at >= 0) { out.splice(at + 1, 0, p); placed.add(p.id); }
    else if (covered >= kept.length - 1) { out.push(p); placed.add(p.id); }
  }
  const uncheckedIds = kept.slice(covered + 1).map(p => p.id);
  return { posts: out, held, unchecked: uncheckedIds.length, uncheckedIds, gap: false };
}

/** Older pages read to check a kept list (60 posts are three of Fedizen's pages; one more for posts in between). After
 *  that many answered pages, kept posts Fedizen still hasn't sent are taken as gone, so nothing old lingers. */
export const VERIFY_PAGES = 4;
