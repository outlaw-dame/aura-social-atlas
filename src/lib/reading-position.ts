/**
 * Where the reader is in a timeline, so leaving and coming back (or opening another device) lands on the same post
 * while newer posts load above it. How the big three do it (checked November 2026):
 * - Mastodon keeps a position per account on the server (markers: `home` and `notifications`, `last_read_id`); its web
 *   app saves at most every 5 minutes and once more as the page closes (actions/markers.ts); mobile apps use `home`.
 * - Bonfire keeps the same markers as a position, last write wins, and its own web app resumes Home from one saved in
 *   the last 30 minutes (bonfire_social markers.ex), so a position Atlas saves carries over to Fedizen's site too.
 * - Bluesky keeps the newest pages of Following on the device and corrects the scroll by exactly the height added
 *   above, so the post being read doesn't move (social-app followingV2: followingSnapshot.ts, anchorCorrection.ts).
 * Atlas keeps the post at the top of the screen and how far below the top it sits, on this device (instantly) and on
 * Fedizen (a minute after scrolling settles, and when the page is hidden); it opens on whichever was saved last.
 */

export type ReadingPosition = { v: 1; id: string; date?: string; offset: number; at: number };

const KEY = (uid: string, feed: string) => `atlas-position:${uid}:${feed}`;
/** A position older than this is a fresh start, not a place to return to (Home kept on the device lasts 6 h). */
export const POSITION_MAX_AGE = 6 * 3_600_000;

export function readPosition(uid: string, feed: string, now = Date.now()): ReadingPosition | null {
  try {
    const raw = localStorage.getItem(KEY(uid, feed));
    if (!raw) return null;
    const p = JSON.parse(raw) as ReadingPosition;
    if (p?.v !== 1 || typeof p.id !== 'string' || !p.id || typeof p.at !== 'number' || typeof p.offset !== 'number') return null;
    if (now - p.at > POSITION_MAX_AGE || p.at > now + 60_000) return null;
    return p;
  } catch { return null; }
}

export function writePosition(uid: string, feed: string, p: Omit<ReadingPosition, 'v' | 'at'>, now = Date.now()) {
  try { localStorage.setItem(KEY(uid, feed), JSON.stringify({ v: 1, ...p, at: now } satisfies ReadingPosition)); } catch { /* storage off or full */ }
}

export function clearPosition(uid: string, feed: string) {
  try { localStorage.removeItem(KEY(uid, feed)); } catch { /* nothing kept */ }
}

/**
 * Where to open: this device's position, or Fedizen's marker when it was saved later (another device, or Fedizen's own
 * site). A marker carries no offset, so its post goes to the top. None when neither is recent.
 */
export function whereToOpen(local: ReadingPosition | null, marker: { id: string | null; at: number | null } | null, now = Date.now()): { id: string; offset: number; date?: string } | null {
  const m = marker?.id && marker.at && now - marker.at <= POSITION_MAX_AGE ? { id: marker.id, at: marker.at } : null;
  if (local && (!m || local.at >= m.at || m.id === local.id)) return { id: local.id, offset: local.offset, ...(local.date ? { date: local.date } : {}) };
  return m ? { id: m.id, offset: 0 } : null;
}

/**
 * What to do to bring the post into view: it's loaded (scroll to it), or older than everything loaded and there are
 * older pages (load one more), or it's gone (give up: deleted, filtered, or too far back).
 */
export function findStep(ids: string[], target: { id: string; date?: string }, oldestLoaded: string | undefined, canLoadOlder: boolean, loadsSoFar: number, maxLoads = 4): 'scroll' | 'load' | 'stop' {
  if (ids.includes(target.id)) return 'scroll';
  if (!canLoadOlder || loadsSoFar >= maxLoads) return 'stop';
  // Without dates, one more page is worth a try; with them, only when the post is older than what's loaded.
  if (target.date && oldestLoaded && Date.parse(target.date) > Date.parse(oldestLoaded)) return 'stop';
  return 'load';
}
