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
export type DeviceFeed = 'home' | 'foryou' | 'local';
export const DEVICE_FEED_MAX_AGE_MS = 6 * 60 * 60_000;
export const DEVICE_FEED_FRESH_MS = 60_000;
export const DEVICE_POST_MAX_AGE_MS = 6 * 60 * 60_000;
export const DEVICE_POST_LIMIT = 180;
const DB_NAME = 'atlas-read-cache';
const VERSION = 2;
const FEEDS = 'feeds', POSTS = 'posts', FENCES = 'fences';
const FEED_MAX_BYTES: Record<DeviceFeed, number> = { home: 1_500_000, foryou: 600_000, local: 400_000 };
const POST_MAX_BYTES = 35_000;
const FEED_POST_LIMIT = 60;
// Optional IndexedDB must never hold an auth action or a provider read
// indefinitely. A browser that stalls an open/transaction is unavailable.
export const DEVICE_DB_MAX_WAIT_MS = 4_000;

type Snapshot<T> = { uid: string; feed: DeviceFeed; ownerHandle: string; grantGeneration: string; savedAt: number; data: T };
type IndexedPost<P> = { uid: string; statusId: string; ownerHandle: string; grantGeneration: string; savedAt: number; post: P };
/** Browser records require a version issued from an authenticated, fresh
 * server-side grant row, not just the current Fedizen display handle. */
export const validGrantGeneration = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
type DurableFence = { uid: string; clearedAt: number };

// Bump synchronously when an account signs out/disconnects. Any in-flight read or
// write from the old generation is denied, including writes waiting for IDB to open.
const epochs = new Map<string, number>();
const clearing = new Map<string, Promise<void>>();
const epochListeners = new Map<string, Set<() => void>>();
/** React subscribers synchronously stop using a previous Fedizen owner after a clear. */
export function subscribeDeviceCacheEpoch(uid: string, listener: () => void): () => void {
  if (!uid) return () => {};
  const set = epochListeners.get(uid) ?? new Set<() => void>();
  set.add(listener);
  epochListeners.set(uid, set);
  return () => {
    set.delete(listener);
    if (!set.size && epochListeners.get(uid) === set) epochListeners.delete(uid);
  };
}
const epochOf = (uid: string) => epochs.get(uid) ?? 0;
/** Capture when scheduling work that must not survive a disconnect or sign-out. */
export const deviceCacheEpoch = (uid: string) => epochOf(uid);
export const cacheAgeValid = (savedAt: number, now: number, ttl: number) =>
  Number.isFinite(savedAt) && Number.isFinite(now) && savedAt > 0 && now >= savedAt && now - savedAt <= ttl;
/** Cross-tab authorization tombstone: a late writer must never resurrect an earlier response. */
export const passesDurableFence = (savedAt: number, clearedAt: number) =>
  Number.isFinite(savedAt) && Number.isFinite(clearedAt) && savedAt > clearedAt;
/** Compare the full on-disk generation; recency alone cannot make a stale
 * response valid after another tab changed the grant. */
export const matchesDurableFence = (expected: number | null, actual: number) =>
  expected !== null && Number.isFinite(expected) && expected >= 0 &&
  Number.isFinite(actual) && expected === actual;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB unavailable')); return; }
    let rejected = false;
    const req = indexedDB.open(DB_NAME, VERSION);
    const fail = (error: Error) => {
      if (rejected) return;
      rejected = true;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new Error('IndexedDB open timed out'));
      try { req.transaction?.abort(); } catch { /* browser may already have closed it */ }
    }, DEVICE_DB_MAX_WAIT_MS);
    req.onupgradeneeded = () => {
      // A request can finally upgrade after the caller timed out. Never
      // mutate schema for a cache the reader has already rejected.
      if (rejected) {
        try { req.transaction?.abort(); } catch { /* no active transaction */ }
        return;
      }
      const db = req.result;
      if (!db.objectStoreNames.contains(FEEDS)) {
        const feeds = db.createObjectStore(FEEDS, { keyPath: ['uid', 'feed'] });
        feeds.createIndex('byUser', 'uid');
      }
      if (!db.objectStoreNames.contains(POSTS)) {
        const posts = db.createObjectStore(POSTS, { keyPath: ['uid', 'statusId'] });
        posts.createIndex('byUser', 'uid');
        posts.createIndex('byUserAge', ['uid', 'savedAt']);
      }
      if (!db.objectStoreNames.contains(FENCES)) {
        const fences = db.createObjectStore(FENCES, { keyPath: 'uid' });
        fences.createIndex('byAge', 'clearedAt');
      }
    };
    req.onblocked = () => fail(new Error('IndexedDB upgrade blocked'));
    req.onerror = () => fail(req.error ?? new Error('IndexedDB open failed'));
    req.onsuccess = () => {
      if (rejected) { req.result.close(); return; }
      clearTimeout(timer);
      // Old tabs must close their connections, otherwise a v1→v2 upgrade is blocked.
      req.result.onversionchange = () => req.result.close();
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
      let finished = false;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve(answer);
      };
      const timer = setTimeout(() => {
        finish(new Error('IndexedDB transaction timed out'));
        try { tx.abort(); } catch { /* inactive or already finished */ }
      }, DEVICE_DB_MAX_WAIT_MS);
      tx.oncomplete = () => finish();
      tx.onabort = () => finish(tx.error ?? new Error('IndexedDB transaction aborted'));
      tx.onerror = () => finish(tx.error ?? new Error('IndexedDB transaction failed'));
      try { work(tx, v => { answer = v; }); }
      catch (error) {
        finish(error instanceof Error ? error : new Error('IndexedDB transaction failed'));
        try { tx.abort(); } catch { /* inactive or already finished */ }
      }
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
    const p = candidate as {
      id?: unknown; paragraphs?: unknown; visibility?: unknown; tombstone?: unknown;
      quote?: unknown; replyTo?: { post?: { visibility?: unknown } };
    };
    // A browser disk snapshot is a weaker freshness boundary than Fedizen.
    // Until owner moderation, delete and audience revisions can be checked,
    // persist only posts explicitly labeled PUBLIC by the provider.
    // Unlisted, followers-only, direct, missing visibility, tombstones and
    // embedded private parent/quoted body cannot enter durable storage.
    return p.visibility === 'public' && p.tombstone !== true &&
      p.quote === undefined && p.replyTo?.post === undefined &&
      typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 512 &&
      Array.isArray(p.paragraphs) && p.paragraphs.every(part => typeof part === 'string');
  })) return false;
  // For You may return a degraded but non-error page when any source was refused.
  // Never persist that incomplete result as a fresh answer.
  if (feed === 'home') {
    const home = data as { connected?: unknown; accountHandle?: unknown; notices?: unknown[]; savedAt?: unknown };
    if (home.connected !== true || typeof home.accountHandle !== 'string' ||
      !Array.isArray(home.notices) || home.notices.length > 0 ||
      home.savedAt !== undefined) return false;
  }
  const missing = (data as { missing?: unknown }).missing;
  if (feed === 'foryou' && (!Array.isArray(missing) || missing.length > 0)) return false;
  try { return new TextEncoder().encode(JSON.stringify(data)).byteLength <= FEED_MAX_BYTES[feed]; }
  catch { return false; }
}

type FeedAnswer = { posts: unknown[]; error?: unknown; kept?: unknown };

/** Version of the durable per-owner fence witnessed during authenticated
 * hydration. A writer MUST present that same generation to commit. This is
 * stronger than comparing timestamps: stale in-memory data can be updated
 * after another tab clears the account and would otherwise look "new". */
export async function readDeviceCacheFence(uid: string): Promise<number | null> {
  if (!uid) return null;
  const generation = epochOf(uid);
  try {
    await clearing.get(uid);
    const db = await openDatabase();
    const version = await settled<number>(db, [FENCES], 'readonly', (tx, set) => {
      const req = tx.objectStore(FENCES).get(uid);
      req.onsuccess = () => set((req.result as DurableFence | undefined)?.clearedAt ?? 0);
    }, 0);
    return generation === epochOf(uid) ? version : null;
  } catch { return null; }
}

/** Returns a dated snapshot, so TanStack Query preserves original staleness. */
export async function readDeviceFeed<T extends FeedAnswer>(uid: string, feed: DeviceFeed,
  ownerHandle: string, grantGeneration: string, now = Date.now()): Promise<{ data: T & { kept: true }; savedAt: number } | null> {
  if (!uid || !ownerHandle || !validGrantGeneration(grantGeneration)) return null;
  const generation = epochOf(uid);
  try {
    await clearing.get(uid);
    const db = await openDatabase();
    const found = await settled<{ value: Snapshot<T> | null; clearedAt: number }>(
      db, [FEEDS, FENCES], 'readonly', (tx, set) => {
        const result: { value: Snapshot<T> | null; clearedAt: number } = { value: null, clearedAt: 0 };
        const page = tx.objectStore(FEEDS).get([uid, feed]);
        page.onsuccess = () => { result.value = (page.result as Snapshot<T> | undefined) ?? null; set(result); };
        const fence = tx.objectStore(FENCES).get(uid);
        fence.onsuccess = () => { result.clearedAt = (fence.result as DurableFence | undefined)?.clearedAt ?? 0; set(result); };
      }, { value: null, clearedAt: 0 });
    if (generation !== epochOf(uid) || !found.value || found.value.ownerHandle !== ownerHandle ||
      found.value.grantGeneration !== grantGeneration ||
      (feed === 'home' && (found.value.data as { accountHandle?: unknown }).accountHandle !== ownerHandle) ||
      !passesDurableFence(found.value.savedAt, found.clearedAt) ||
      !cacheAgeValid(found.value.savedAt, now, DEVICE_FEED_MAX_AGE_MS) ||
      !cacheableFeedSnapshot(feed, found.value.data)) return null;
    return { savedAt: found.value.savedAt, data: { ...found.value.data, kept: true } };
  } catch { return null; }
}

/** Indexed lookup is for placeholders only; callers MUST recheck live authorization before acting/displaying private data. */
export async function readIndexedPost<P>(uid: string, statusId: string, ownerHandle: string,
  grantGeneration: string, now = Date.now()): Promise<P | null> {
  if (!uid || !statusId || !ownerHandle || !validGrantGeneration(grantGeneration)) return null;
  const generation = epochOf(uid);
  try {
    await clearing.get(uid);
    const db = await openDatabase();
    const found = await settled<{ value: IndexedPost<P> | null; clearedAt: number }>(
      db, [POSTS, FENCES], 'readonly', (tx, set) => {
        const result: { value: IndexedPost<P> | null; clearedAt: number } = { value: null, clearedAt: 0 };
        const req = tx.objectStore(POSTS).get([uid, statusId]);
        req.onsuccess = () => { result.value = (req.result as IndexedPost<P> | undefined) ?? null; set(result); };
        const fence = tx.objectStore(FENCES).get(uid);
        fence.onsuccess = () => { result.clearedAt = (fence.result as DurableFence | undefined)?.clearedAt ?? 0; set(result); };
      }, { value: null, clearedAt: 0 });
    return generation === epochOf(uid) && found.value && found.value.ownerHandle === ownerHandle &&
      found.value.grantGeneration === grantGeneration &&
      passesDurableFence(found.value.savedAt, found.clearedAt) &&
      cacheAgeValid(found.value.savedAt, now, DEVICE_POST_MAX_AGE_MS)
      ? found.value.post : null;
  } catch { return null; }
}

/** Stores only a valid complete page. Older writes cannot replace newer pages. */
export async function writeDeviceFeed<T extends FeedAnswer>(uid: string, feed: DeviceFeed,
  ownerHandle: string, grantGeneration: string, data: T, savedAt = Date.now(),
  expectedEpoch = epochOf(uid), expectedFence: number | null = null): Promise<boolean> {
  if (!uid || !ownerHandle || !validGrantGeneration(grantGeneration) ||
      expectedEpoch !== epochOf(uid) ||
      !matchesDurableFence(expectedFence, expectedFence ?? NaN) ||
      (feed === 'home' && (data as { accountHandle?: unknown }).accountHandle !== ownerHandle) ||
      !cacheAgeValid(savedAt, Date.now(), DEVICE_FEED_MAX_AGE_MS) || !cacheableFeedSnapshot(feed, data)) return false;
  const generation = expectedEpoch;
  try {
    await clearing.get(uid);
    const db = await openDatabase();
    if (generation !== epochOf(uid)) { db.close(); return false; }
    return await settled<boolean>(db, [FEEDS, POSTS, FENCES], 'readwrite', (tx, set) => {
      const feedStore = tx.objectStore(FEEDS), postStore = tx.objectStore(POSTS);
      // Tombstones survive across tabs, including a suspended tab that missed BroadcastChannel.
      const fence = tx.objectStore(FENCES).get(uid);
      fence.onsuccess = () => {
        const clearedAt = (fence.result as DurableFence | undefined)?.clearedAt ?? 0;
        if (!matchesDurableFence(expectedFence, clearedAt) ||
          !passesDurableFence(savedAt, clearedAt) || generation !== epochOf(uid)) return;
        const prev = feedStore.get([uid, feed]);
        prev.onsuccess = () => {
        const existing = prev.result as Snapshot<T> | undefined;
        if (generation !== epochOf(uid) || (existing?.ownerHandle === ownerHandle && existing.grantGeneration === grantGeneration &&
          existing.savedAt > savedAt)) return;
        feedStore.put({ uid, feed, ownerHandle, grantGeneration, savedAt, data } satisfies Snapshot<T>);
        const seen = new Set<string>();
        for (const candidate of data.posts.slice(0, FEED_POST_LIMIT)) {
          if (!candidate || typeof candidate !== 'object') continue;
          const p = candidate as { statusId?: unknown; id?: unknown; paragraphs?: unknown };
          const id = typeof p.statusId === 'string' && p.statusId ? p.statusId : p.id;
          if (typeof id !== 'string' || !id || id.length > 512 || seen.has(id) || !Array.isArray(p.paragraphs)) continue;
          seen.add(id);
          try {
            if (new TextEncoder().encode(JSON.stringify(p)).byteLength <= POST_MAX_BYTES) {
              postStore.put({ uid, statusId: id, ownerHandle, grantGeneration, savedAt, post: candidate });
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
  // Persisted fences still protect a writer if its idle owner's RAM entry is evicted.
  while (epochs.size > 1_000) epochs.delete(epochs.keys().next().value!);
  for (const listener of epochListeners.get(uid) ?? []) listener();
  const old = clearing.get(uid);
  const p = (async () => {
    try {
      await old;
      const db = await openDatabase();
      await settled<void>(db, [FEEDS, POSTS, FENCES], 'readwrite', tx => {
        const fenceStore = tx.objectStore(FENCES);
        const existing = fenceStore.get(uid);
        existing.onsuccess = () => {
          const previousAt = (existing.result as DurableFence | undefined)?.clearedAt ?? 0;
          fenceStore.put({ uid, clearedAt: Math.max(previousAt + 1, Date.now()) } satisfies DurableFence);
        };
        // After the longest usable saved page has expired, old writers fail the
        // normal six-hour age check even without their old tombstone. Bound the
        // fence ledger without a global unbounded sweep.
        const expired = fenceStore.index('byAge').openCursor(
          IDBKeyRange.upperBound(Date.now() - DEVICE_FEED_MAX_AGE_MS - 60 * 60_000));
        let trimmed = 0;
        expired.onsuccess = () => {
          const cursor = expired.result;
          if (cursor && trimmed < 32) { trimmed++; cursor.delete(); cursor.continue(); }
        };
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
