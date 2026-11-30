/**
 * Queryable, best-effort device cache for the FIRST page of an authorized Fedizen feed.
 * Fedizen remains authoritative: these entries are display snapshots, NOT proof that a
 * person may still read an item. Never use an indexed post to bypass server authorization,
 * block/mute checks, tombstones, or a grant-revocation response.
 *
 * Unlike the old per-feed localStorage blobs, posts can be found by [Atlas uid, statusId].
 * No bearer, session, moderation policy or DM is stored here. The verified
 * Fedizen handle binds an Atlas account's cached pages to its actual social identity.
 * IndexedDB may be unavailable (private browsing, disabled storage, quota): the UI simply
 * fetches from Fedizen as before. Writes, trims, and per-owner deletion are transactions.
 */
export type DeviceFeed = 'foryou' | 'local';
export const DEVICE_FEED_MAX_AGE_MS = 6 * 60 * 60_000;
export const DEVICE_FEED_FRESH_MS = 60_000;
export const DEVICE_POST_MAX_AGE_MS = 6 * 60 * 60_000;
export const DEVICE_POST_LIMIT = 180;
const DB_NAME = 'atlas-read-cache';
const VERSION = 1;
const FEEDS = 'feeds', POSTS = 'posts';
const FEED_MAX_BYTES: Record<DeviceFeed, number> = { foryou: 600_000, local: 400_000 };
const POST_MAX_BYTES = 35_000;
const FEED_POST_LIMIT = 60;

type Snapshot<T> = { uid: string; feed: DeviceFeed; ownerHandle: string; savedAt: number; data: T };
type IndexedPost<P> = { uid: string; statusId: string; ownerHandle: string; savedAt: number; post: P };

// Bump synchronously when an account signs out/disconnects. Any in-flight read or
// write from the old generation is denied, including writes waiting for IDB to open.
const epochs = new Map<string, number>();
const clearing = new Map<string, Promise<void>>();
const epochOf = (uid: string) => epochs.get(uid) ?? 0;
/** Capture when scheduling work that must not survive a disconnect or sign-out. */
export const deviceCacheEpoch = (uid: string) => epochOf(uid);
export const cacheAgeValid = (savedAt: number, now: number, ttl: number) =>
  Number.isFinite(savedAt) && Number.isFinite(now) && savedAt > 0 && now >= savedAt && now - savedAt <= ttl;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB unavailable')); return; }
    let rejected = false;
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const feeds = db.createObjectStore(FEEDS, { keyPath: ['uid', 'feed'] });
      feeds.createIndex('byUser', 'uid');
      const posts = db.createObjectStore(POSTS, { keyPath: ['uid', 'statusId'] });
      posts.createIndex('byUser', 'uid');
      posts.createIndex('byUserAge', ['uid', 'savedAt']);
    };
    req.onblocked = () => { rejected = true; reject(new Error('IndexedDB upgrade blocked')); };
    req.onerror = () => { rejected = true; reject(req.error); };
    req.onsuccess = () => {
      if (rejected) { req.result.close(); return; }
      resolve(req.result);
    };
  });
}

async function settled<T>(db: IDBDatabase, stores: string[], mode: IDBTransactionMode,
  work: (tx: IDBTransaction, set: (v: T) => void) => void, fallback: T): Promise<T> {
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let answer = fallback;
      tx.oncomplete = () => resolve(answer);
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
      work(tx, v => { answer = v; });
    });
  } finally { db.close(); }
}

export function cacheableFeedSnapshot<T extends { posts?: unknown[]; error?: unknown; kept?: unknown }>(
  feed: DeviceFeed, data: T): boolean {
  if (!data || typeof data !== 'object' || data.error || data.kept || !Array.isArray(data.posts) || !data.posts.length) return false;
  // A stale/corrupt browser record is not trusted merely because it has a
  // plausible array. Fedizen's normalized feed cards always carry these fields.
  if (!data.posts.every(candidate => {
    if (!candidate || typeof candidate !== 'object') return false;
    const p = candidate as { id?: unknown; paragraphs?: unknown };
    return typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 512 &&
      Array.isArray(p.paragraphs) && p.paragraphs.every(part => typeof part === 'string');
  })) return false;
  // For You may return a degraded but non-error page when any source was refused.
  // Never persist that incomplete result as a fresh answer.
  const missing = (data as { missing?: unknown }).missing;
  if (Array.isArray(missing) && missing.length > 0) return false;
  try { return new TextEncoder().encode(JSON.stringify(data)).byteLength <= FEED_MAX_BYTES[feed]; }
  catch { return false; }
}

type FeedAnswer = { posts: unknown[]; error?: unknown; kept?: unknown };

/** Returns a dated snapshot, so TanStack Query preserves original staleness. */
export async function readDeviceFeed<T extends FeedAnswer>(uid: string, feed: DeviceFeed,
  ownerHandle: string, now = Date.now()): Promise<{ data: T & { kept: true }; savedAt: number } | null> {
  if (!uid || !ownerHandle) return null;
  const generation = epochOf(uid);
  try {
    await clearing.get(uid);
    const db = await openDatabase();
    const found = await settled<Snapshot<T> | null>(db, [FEEDS], 'readonly', (tx, set) => {
      const req = tx.objectStore(FEEDS).get([uid, feed]);
      req.onsuccess = () => set((req.result as Snapshot<T> | undefined) ?? null);
    }, null);
    if (generation !== epochOf(uid) || !found || found.ownerHandle !== ownerHandle ||
      !cacheAgeValid(found.savedAt, now, DEVICE_FEED_MAX_AGE_MS) ||
      !cacheableFeedSnapshot(feed, found.data)) return null;
    return { savedAt: found.savedAt, data: { ...found.data, kept: true } };
  } catch { return null; }
}

/** Indexed lookup is for placeholders only; callers MUST recheck live authorization before acting/displaying private data. */
export async function readIndexedPost<P>(uid: string, statusId: string, ownerHandle: string, now = Date.now()): Promise<P | null> {
  if (!uid || !statusId || !ownerHandle) return null;
  const generation = epochOf(uid);
  try {
    await clearing.get(uid);
    const db = await openDatabase();
    const found = await settled<IndexedPost<P> | null>(db, [POSTS], 'readonly', (tx, set) => {
      const req = tx.objectStore(POSTS).get([uid, statusId]);
      req.onsuccess = () => set((req.result as IndexedPost<P> | undefined) ?? null);
    }, null);
    return generation === epochOf(uid) && found && found.ownerHandle === ownerHandle &&
      cacheAgeValid(found.savedAt, now, DEVICE_POST_MAX_AGE_MS)
      ? found.post : null;
  } catch { return null; }
}

/** Stores only a valid complete page. Older writes cannot replace newer pages. */
export async function writeDeviceFeed<T extends FeedAnswer>(uid: string, feed: DeviceFeed,
  ownerHandle: string, data: T, savedAt = Date.now(), expectedEpoch = epochOf(uid)): Promise<boolean> {
  if (!uid || !ownerHandle || expectedEpoch !== epochOf(uid) ||
      !cacheAgeValid(savedAt, Date.now(), DEVICE_FEED_MAX_AGE_MS) || !cacheableFeedSnapshot(feed, data)) return false;
  const generation = expectedEpoch;
  try {
    await clearing.get(uid);
    const db = await openDatabase();
    if (generation !== epochOf(uid)) { db.close(); return false; }
    return await settled<boolean>(db, [FEEDS, POSTS], 'readwrite', (tx, set) => {
      const feedStore = tx.objectStore(FEEDS), postStore = tx.objectStore(POSTS);
      const prev = feedStore.get([uid, feed]);
      prev.onsuccess = () => {
        const existing = prev.result as Snapshot<T> | undefined;
        if (generation !== epochOf(uid) || (existing?.ownerHandle === ownerHandle && (existing.savedAt > savedAt))) return;
        feedStore.put({ uid, feed, ownerHandle, savedAt, data } satisfies Snapshot<T>);
        const seen = new Set<string>();
        for (const candidate of data.posts.slice(0, FEED_POST_LIMIT)) {
          if (!candidate || typeof candidate !== 'object') continue;
          const p = candidate as { statusId?: unknown; id?: unknown; paragraphs?: unknown };
          const id = typeof p.statusId === 'string' && p.statusId ? p.statusId : p.id;
          if (typeof id !== 'string' || !id || id.length > 512 || seen.has(id) || !Array.isArray(p.paragraphs)) continue;
          seen.add(id);
          try {
            if (new TextEncoder().encode(JSON.stringify(p)).byteLength <= POST_MAX_BYTES) {
              postStore.put({ uid, statusId: id, ownerHandle, savedAt, post: candidate });
            }
          } catch { /* an unserializable post is never indexed */ }
        }
        // One bounded index per account; delete oldest posts atomically with this page.
        const idx = postStore.index('byUserAge');
        const count = postStore.index('byUser').count(IDBKeyRange.only(uid));
        count.onsuccess = () => {
          let excess = count.result - DEVICE_POST_LIMIT;
          if (excess <= 0) return;
          const cur = idx.openCursor(IDBKeyRange.bound([uid, 0], [uid, Number.MAX_SAFE_INTEGER]));
          cur.onsuccess = () => {
            const row = cur.result;
            if (row && excess > 0) { excess--; row.delete(); row.continue(); }
          };
        };
        set(true);
      };
    }, false);
  } catch { return false; }
}

/**
 * Called on sign-out, account switch and Fedizen disconnect. Invalidates synchronously,
 * even when disk deletion is pending or storage is disabled.
 */
export function clearDeviceFeedCache(uid: string): Promise<void> {
  if (!uid) return Promise.resolve();
  epochs.set(uid, epochOf(uid) + 1);
  const old = clearing.get(uid);
  const p = (async () => {
    try {
      await old;
      const db = await openDatabase();
      await settled<void>(db, [FEEDS, POSTS], 'readwrite', tx => {
        for (const store of [FEEDS, POSTS]) {
          const req = tx.objectStore(store).index('byUser').openCursor(IDBKeyRange.only(uid));
          req.onsuccess = () => {
            const cur = req.result;
            if (cur) { cur.delete(); cur.continue(); }
          };
        }
      }, undefined);
    } catch { /* missing/blocked storage must not prevent signing out */ }
  })();
  clearing.set(uid, p);
  void p.then(() => { if (clearing.get(uid) === p) clearing.delete(uid); });
  return p;
}
