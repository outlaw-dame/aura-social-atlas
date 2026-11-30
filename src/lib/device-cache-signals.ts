/**
 * Cross-tab INVALIDATION ONLY. Never transfer feed bodies, tokens, private IDs
 * beyond the owner UUID, moderation state, or permission decisions over this bus.
 *
 * BroadcastChannel is fast; storage events are a fallback for browsers without it.
 * IndexedDB's durable fence is the authority against suspended writers that miss
 * either notification. These messages may only REMOVE cached state, never grant it.
 */
const CHANNEL = 'atlas-device-cache-invalidation-v1';
const STORAGE_EVENT = 'atlas-device-cache-invalidation';
const VERSION = 1;
type Notice = { v: 1; uid: string; at: number; sender: string; serial: number };
const sender = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
  ? crypto.randomUUID() : 'tab-' + Math.random().toString(36).slice(2);
let serial = 0;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Accept same-origin, recent, well-formed owner invalidations only. */
export function validCacheNotice(raw: unknown, now = Date.now()): raw is Notice {
  if (!raw || typeof raw !== 'object') return false;
  const n = raw as Partial<Notice>;
  return n.v === VERSION && typeof n.uid === 'string' && UUID.test(n.uid) &&
    typeof n.sender === 'string' && n.sender.length > 0 && n.sender.length <= 80 &&
    Number.isSafeInteger(n.serial) && (n.serial ?? 0) > 0 &&
    typeof n.at === 'number' && Number.isFinite(n.at) && n.at > 0 &&
    // A suspended tab can receive an hours-old sign-out notice on resume.
    // Late clears are ALWAYS safe; rejecting them can expose stale private data.
    n.at <= now + 5_000;
}

/** Publishes a change already applied locally; never throws on storage denial. */
export function broadcastDeviceCacheClear(uid: string) {
  if (!UUID.test(uid) || typeof window === 'undefined') return;
  const notice: Notice = { v: 1, uid, at: Date.now(), sender, serial: ++serial };
  if (typeof BroadcastChannel !== 'undefined') {
    try { const bc = new BroadcastChannel(CHANNEL); bc.postMessage(notice); bc.close(); } catch { /* fallback below */ }
  }
  try {
    localStorage.setItem(STORAGE_EVENT, JSON.stringify(notice));
    localStorage.removeItem(STORAGE_EVENT);
  } catch { /* IndexedDB fence remains authoritative on next read/write */ }
}

/** One active subscription per application provider; duplicate channels are closed on unmount. */
export function subscribeDeviceCacheClears(onClear: (uid: string) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const recent = new Set<string>();
  let bc: BroadcastChannel | null = null;
  const receive = (data: unknown) => {
    if (!validCacheNotice(data) || data.sender === sender) return;
    const key = data.sender + ':' + data.serial;
    if (recent.has(key)) return;
    recent.add(key);
    if (recent.size > 128) recent.delete(recent.values().next().value!);
    onClear(data.uid);
  };
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      bc = new BroadcastChannel(CHANNEL);
      bc.addEventListener('message', onBroadcast);
    } catch { bc = null; }
  }
  function onBroadcast(e: MessageEvent) { receive(e.data); }
  const onStorage = (e: StorageEvent) => {
    if (e.key !== STORAGE_EVENT || !e.newValue) return;
    try { receive(JSON.parse(e.newValue)); } catch { /* malformed message ignored */ }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('storage', onStorage);
    if (bc) { bc.removeEventListener('message', onBroadcast); bc.close(); }
    recent.clear();
  };
}
