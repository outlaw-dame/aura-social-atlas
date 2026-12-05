/**
 * Live updates that don't miss anything (server only), on Durable Streams.
 *
 * Mastodon's streaming API, which Fedizen speaks, has no way to replay what a client missed, so every reconnect of
 * /api/live (every 25 minutes, a hidden tab, a dropped connection, a refresh) lost what happened in between, and pages
 * re-read their feeds to catch up. Here each person gets one hub: one connection to Fedizen (openUpstream in
 * live.server.ts), whatever number of tabs and devices they have open, and every event it passes on is appended to a
 * Durable Stream of their own on Atlas's private stream server. A tab reads that stream through
 * /api/live-stream/$hubId and remembers how far it got, so when it comes back it reads from there: nothing missed and
 * nothing twice.
 *
 * - A hub stays while it's read: each read marks it, and one not read for IDLE_MS is closed (Fedizen connection
 *   closed, stream closed and left to expire after STREAM_TTL_SECONDS).
 * - If Fedizen's side drops, the hub reconnects with backoff and appends `resync` before the new `ready`: events may
 *   have been missed upstream, so readers refresh what they show (the one gap no stream can fill).
 * - `off` (no Fedizen connection, or access ended) is appended and the hub closes; readers wait for a change of session.
 * - Hubs live in this server's memory: after a restart a reader's hub is gone (404), it asks for a new one and treats
 *   that as a gap too.
 * - Only the events live.server.ts already sends the browser go on the stream: never the Fedizen token.
 * - A hub's stream is replaced every ROTATE_MS (`rotate` on the old one: readers move to the new one from its start,
 *   missing nothing), and Fedizen's connection renewed every RENEW_MS, the new one up before the old one closes, with
 *   post and delete ids de-duplicated while they overlap.
 * - An append that fails closes the hub, so readers come back and catch up rather than silently miss an event.
 * - When Fedizen's side can't send posts (Bonfire's SSE, used while Fedizen's WebSocket refuses Atlas), the hub checks
 *   Home itself, once per person however many tabs, and appends new posts as `post` events, oldest first: every tab gets
 *   them at once and their own checks drop to a safety net. Every POLL_MIN_MS while posts turn up, slowing to
 *   POLL_MAX_MS; only while a tab is reading; more new posts than one page holds is a `resync` (tabs check Home).
 * - Open conversations are watched here too (watchConversation): Fedizen's API has no stream for one conversation, so
 *   each tab used to read it again every 45 s. A tab with a conversation open asks the hub to watch it (a lease it
 *   renews); the hub reads its context once per person however many tabs and devices have it open, every WATCH_MIN_MS
 *   after a change, slowing to WATCH_MAX_MS while nothing changes, only while a tab is reading, and appends `thread`
 *   (with the status id) when its posts or edits changed or it's gone. Tabs read it again then, and otherwise only as a
 *   safety net. Because it's on the stream, a tab that was away still gets it from where it left off.
 */
import { DurableStream } from '@durable-streams/client';
import { openUpstream, type Outgoing } from './live.server';
import { ingestionLiveEnabled, readIngestionLiveRevision } from './ingestion-live-revision.server';
import { onModerationInvalidated } from './moderation-change.server';
import { onLocalOwnerConnectionChange } from './owner-connection-change.server';
import { liveMayPublish, type LiveOwnerAuthority } from './live-owner-authority.server';
import { ownerWitnessEnabled } from './fedizen-owner-batch-witness.server';
import { ensureLiveOwnerGrantSignal, onRemoteGrantRetirement } from './live-owner-grant-signal.server';
import { fromStatuses, type FedizenPost } from './fedizen-feed';
import type { DurableConfig } from './assistant/durable.server';
import { conversationSig } from './thread-live';

export const IDLE_MS = 10 * 60_000;
export const STREAM_TTL_SECONDS = 60 * 60;
/** A hub's stream is replaced by a fresh one this often, so a tab left open for days doesn't grow one without end. */
export const ROTATE_MS = 6 * 60 * 60_000;
/**
 * Fedizen's connection is renewed this often, the new one opened before the old is closed, so a connection that went
 * quiet without closing can't leave a hub silent for long — and the renewal itself misses nothing.
 */
export const RENEW_MS = 30 * 60_000;
const SWEEP_MS = 60_000;
/** Home checks on the server while Fedizen's side sends no posts (same rhythm as a tab's own checks, capped lower). */
export const POLL_MIN_MS = 30_000, POLL_MAX_MS = 120_000;
const SEEN_KEEP = 100;
/** Watching open conversations: soonest after a change, slowest while nothing changes; a tab's lease; how many. */
// Each check is one of Fedizen's 60 requests a minute, shared by every reader (fedizen-instance-budget.ts): at most 4
// conversations per person, no more often than the hub's own Home check (POLL_MIN_MS), so a person with every slot in
// use and every conversation busy costs 8 a minute, against 2.7 a minute per conversation per tab before.
export const WATCH_MIN_MS = 30_000, WATCH_MAX_MS = 120_000, WATCH_LEASE_MS = 90_000, WATCH_MAX = 4;
const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

type Hub = {
  id: string;
  userId: string;
  /** Canonical bearer and OAuth generation tied to the retained event log. */
  authority: LiveOwnerAuthority | null;
  lastRead: number;
  createdAt: number;
  stream: DurableStream;
  ready: Promise<void>;
  /** The Fedizen connection in use, by generation; a renewal briefly has two. */
  upstreams: Map<number, () => void>;
  gen: number;
  connectedAt: number;
  attempt: number;
  retry: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  /** Whether posts come too (Fedizen's WebSocket), from the last `ready`; null before one. */
  posts: boolean | null;
  /** While two connections overlap: post and delete ids already passed on, so neither goes on the stream twice. */
  overlapUntil: number;
  recent: Set<string>;
  /** Tabs reading the stream right now (the read route counts them). */
  readers: number;
  /** Immediately abort proxied HTTP readers when this local hub is retired. */
  readerWithdrawals: Set<() => void>;
  /** Checking Home on the server: while Fedizen's side sends no posts. */
  poll: { on: boolean; timer: ReturnType<typeof setTimeout> | null; delay: number; last: number; seen: string[] | null; running: boolean };
  /** Conversations open in a tab, by status id (watchConversation). */
  watched: Map<string, Watch>;
  discoveryRevision?: string | null;
};
/** `sig`: what the last read found (null before one); `subs`: each tab's lease (its id → until when). */
type Watch = { subs: Map<string, number>; sig: string | null; timer: ReturnType<typeof setTimeout> | null; delay: number; last: number; running: boolean };
/** Tabs with one conversation open, per hub, at most. */
const WATCH_SUBS_MAX = 16;
/** Drops leases that ran out; whether any tab still has the conversation open. */
function stillWatched(w: Watch, now: number): boolean {
  for (const [sub, until] of w.subs) if (until <= now) w.subs.delete(sub);
  return w.subs.size > 0;
}

export const hubDeps = {
  now: () => Date.now(),
  /** How long a renewed and an old connection overlap. */
  overlapMs: 10_000,
  /** The server's Home checks: soonest and slowest. */
  pollMinMs: POLL_MIN_MS,
  pollMaxMs: POLL_MAX_MS,
  open: openUpstream,
  stream: (url: string, token: string) => new DurableStream({ url, headers: { Authorization: `Bearer ${token}` }, contentType: 'application/json' }),
  /** The newest page of this person's Home, as Atlas's posts; null when it can't be read right now. */
  home: async (userId: string): Promise<FedizenPost[] | null> => {
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    const t = await tokenFor(userId);
    if (!t) return null;
    // The same read as a tab's check (getFedizenHomeLatest), so the server's micro-cache joins them.
    const r = await fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20');
    return r.status === 200 ? fromStatuses(r.data as never) : null;
  },
  /**
   * What a tab's own check adds to new posts (getFedizenHomeLatest): verified creators, episodes and videos. Only the
   * posts being passed on, so the check itself stays one read.
   */
  enrich: async (userId: string, posts: FedizenPost[]): Promise<FedizenPost[]> => {
    const [{ tokenFor }, { withArticleAuthors }] = await Promise.all([import('./fedizen.server'), import('./feed-enrich.server')]);
    const t = await tokenFor(userId);
    return t ? withArticleAuthors(posts, 1200, t.access_token) : posts;
  },
  /** Watching: soonest and slowest. */
  watchMinMs: WATCH_MIN_MS,
  watchMaxMs: WATCH_MAX_MS,
  /**
   * What a conversation's context holds now, as a fingerprint of its posts and their edits (not their counts, which
   * change all the time and are read with the conversation anyway): 'gone' when Fedizen says it's gone, null when it
   * can't be read right now. One read (the context only; Atlas's micro-cache joins it with a tab's read in flight).
   */
  context: async (userId: string, statusId: string): Promise<string | 'gone' | null> => {
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    const t = await tokenFor(userId);
    if (!t) return null;
    const r = await fedizenGet(t.access_token, `/api/v1/statuses/${statusId}/context`).catch(() => null);
    if (r?.status === 404) return 'gone';
    if (r?.status !== 200) return null;
    const c = r.data[0] as { ancestors?: { id?: unknown; edited_at?: unknown }[]; descendants?: { id?: unknown; edited_at?: unknown }[] } | undefined;
    // As the tab computes it from the same read (thread-live.ts sigOfThread): id and a valid edited_at.
    const ids = (l?: { id?: unknown; edited_at?: unknown }[]) => (l ?? []).map(x => `${String(x.id)}@${typeof x.edited_at === 'string' && !Number.isNaN(Date.parse(x.edited_at)) ? x.edited_at : ''}`);
    return conversationSig(ids(c?.ancestors), ids(c?.descendants));
  },
};

const hubs = new Map<string, Hub>(); // by Atlas user
const byId = new Map<string, Hub>();
let sweeper: ReturnType<typeof setInterval> | null = null;

export const hubPath = (id: string) => `live/${id}`;
export const hubReadPath = (id: string) => `/api/live-stream/${id}`;

function newStream(cfg: { base: string; token: string }, id: string) {
  const stream = hubDeps.stream(`${cfg.base}/${hubPath(id)}`, cfg.token);
  const ready = stream.create({ contentType: 'application/json', ttlSeconds: STREAM_TTL_SECONDS }).then(() => undefined);
  return { stream, ready };
}

function append(h: Hub, e: Outgoing) {
  if (h.closed) return;
  const { stream, ready } = h;
  // Appends queue in order inside the client, after the stream exists. One that fails means readers could miss it:
  // the hub is closed, so they come back for a new one and catch up (resync) rather than silently miss events.
  void ready.then(() => stream.append(JSON.stringify(e))).catch(() => { if (h.stream === stream) close(h); });
}

function close(h: Hub, last?: Outgoing) {
  if (h.closed) return;
  if (last) append(h, last);
  h.closed = true;
  // Closing the durable backing stream may be delayed or fail. Abort THIS
  // process's active HTTP readers now so no retained events can be delivered.
  for (const withdraw of [...h.readerWithdrawals]) {
    try { withdraw(); } catch { /* one broken reader cannot retain the rest */ }
  }
  h.readerWithdrawals.clear();
  if (h.retry) clearTimeout(h.retry);
  stopPolling(h);
  for (const w of h.watched.values()) if (w.timer) clearTimeout(w.timer);
  h.watched.clear();
  for (const c of h.upstreams.values()) { try { c(); } catch { /* gone */ } }
  h.upstreams.clear();
  const { stream, ready } = h;
  void ready.then(() => stream.close()).catch(() => undefined);
  if (hubs.get(h.userId) === h) hubs.delete(h.userId);
  byId.delete(h.id);
}

/** A short fingerprint of an edit's content, so two different edits of one post are never taken for the same. */
function fingerprint(v: unknown): string {
  const t = JSON.stringify(v) ?? '';
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
  return `${t.length}:${(h >>> 0).toString(36)}`;
}

const identity = (e: Outgoing): string | null =>
  e.type === 'post' && e.post && typeof e.post === 'object'
    ? `p:${(e.post as { id?: unknown }).id}${e.edited ? `:e:${fingerprint(e.post)}` : ''}`
    : e.type === 'delete' && typeof e.id === 'string' ? `d:${e.id}` : null;

/** Passes on a post unless it already went on the stream (a renewal's overlap, or the server's own check). */
function passOn(h: Hub, e: Outgoing): boolean {
  const key = identity(e);
  if (key) {
    if (h.recent.has(key) && (e.type !== 'post' || h.poll.on || hubDeps.now() < h.overlapUntil)) return false;
    h.recent.add(key);
    if (h.recent.size > 500) h.recent.delete(h.recent.values().next().value!);
  }
  append(h, e);
  return true;
}

function stopPolling(h: Hub) {
  h.poll.on = false;
  if (h.poll.timer) clearTimeout(h.poll.timer);
  h.poll.timer = null;
}

function startPolling(h: Hub) {
  if (h.poll.on || h.closed) return;
  h.poll.on = true;
  h.poll.delay = hubDeps.pollMinMs;
  schedulePoll(h, 0);
}

/** The next check: only while a tab is reading (reading again starts it, readerOpened). */
function schedulePoll(h: Hub, wait: number) {
  if (h.poll.timer) clearTimeout(h.poll.timer);
  h.poll.timer = null;
  if (!h.poll.on || h.closed || h.readers <= 0) return;
  h.poll.timer = setTimeout(() => { h.poll.timer = null; void pollOnce(h); }, wait);
  (h.poll.timer as { unref?: () => void }).unref?.();
}

async function pollOnce(h: Hub) {
  if (!h.poll.on || h.closed || h.poll.running) return;
  h.poll.running = true;
  h.poll.last = hubDeps.now();
  let found = false;
  try {
    if (h.authority && !(await liveMayPublish(h.authority))) { close(h); return; }
    const posts = await hubDeps.home(h.userId).catch(() => null);
    if (!posts || h.closed || !h.poll.on) return;
    if (h.authority && !(await liveMayPublish(h.authority))) { close(h); return; }
    if (h.closed) return;
    const ids = posts.map(p => p.id);
    const seen = h.poll.seen;
    if (seen) {
      const known = new Set(seen);
      const fresh = posts.filter(p => !known.has(p.id));
      if (fresh.length) {
        found = true;
        // Nothing on this page was seen before: more arrived than one page holds. Tabs check Home and show the gap.
        if (seen.length && !posts.some(p => known.has(p.id))) append(h, { type: 'resync' });
        else {
          const ready = await hubDeps.enrich(h.userId, fresh.reverse()).catch(() => fresh);
          if (h.closed || !h.poll.on) return;
          if (h.authority && !(await liveMayPublish(h.authority))) { close(h); return; }
          for (const post of ready) passOn(h, { type: 'post', post });
        }
      }
    }
    // The first check only notes where Home is: tabs read their own first page.
    h.poll.seen = [...ids, ...(seen ?? []).filter(id => !ids.includes(id))].slice(0, SEEN_KEEP);
  } finally {
    h.poll.running = false;
    h.poll.delay = found ? hubDeps.pollMinMs : Math.min(hubDeps.pollMaxMs, Math.round(h.poll.delay * 1.5));
    schedulePoll(h, h.poll.delay);
  }
}

/** A tab started reading the hub (the read route); call the returned function when it stops. */
export function readerOpened(userId: string, id: string, onWithdraw?: () => void): () => void {
  const h = byId.get(id);
  if (!h || h.closed || h.userId !== userId) {
    onWithdraw?.();
    return () => undefined;
  }
  if (onWithdraw) h.readerWithdrawals.add(onWithdraw);
  h.readers++;
  h.lastRead = hubDeps.now();
  // Coming back to a hub that checks Home: check now if it's been a while, else carry on where it was.
  if (h.poll.on && !h.poll.timer && !h.poll.running) schedulePoll(h, Math.max(0, h.poll.delay - (hubDeps.now() - h.poll.last)));
  for (const [id, w] of h.watched) if (!w.timer && !w.running) scheduleWatch(h, id, Math.max(0, w.delay - (hubDeps.now() - w.last)));
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (onWithdraw) h.readerWithdrawals.delete(onWithdraw);
    h.readers = Math.max(0, h.readers - 1);
    h.lastRead = hubDeps.now();
    if (h.readers === 0 && h.poll.timer) { clearTimeout(h.poll.timer); h.poll.timer = null; }
    if (h.readers === 0) for (const w of h.watched.values()) if (w.timer) { clearTimeout(w.timer); w.timer = null; }
  };
}

/**
 * Tab `sub` has a conversation open (`on`) or closed it. Each tab holds its own lease and renews it while the
 * conversation stays open; one not renewed within WATCH_LEASE_MS ends. The watch lasts while any tab's lease does, so
 * one tab closing or hiding doesn't stop it for the others. `sig` (what the tab read) is the starting point when the
 * watch is new.
 */
export function watchConversation(userId: string, hubId: string, statusId: string, on: boolean, sub: string, sig?: string): { ok: true } | { ok: false; reason: 'no-hub' | 'too-many' } {
  const h = byId.get(hubId);
  if (!h || h.closed || h.userId !== userId) return { ok: false, reason: 'no-hub' };
  const now = hubDeps.now();
  h.lastRead = now;
  const w = h.watched.get(statusId);
  if (!on) {
    if (!w) return { ok: true };
    w.subs.delete(sub);
    if (!stillWatched(w, now)) { if (w.timer) clearTimeout(w.timer); h.watched.delete(statusId); }
    return { ok: true };
  }
  if (w) {
    stillWatched(w, now);
    if (!w.subs.has(sub) && w.subs.size >= WATCH_SUBS_MAX) return { ok: false, reason: 'too-many' };
    w.subs.set(sub, now + WATCH_LEASE_MS);
    return { ok: true };
  }
  for (const [id, x] of h.watched) if (!stillWatched(x, now)) { if (x.timer) clearTimeout(x.timer); h.watched.delete(id); }
  if (h.watched.size >= WATCH_MAX) return { ok: false, reason: 'too-many' };
  h.watched.set(statusId, { subs: new Map([[sub, now + WATCH_LEASE_MS]]), sig: sig ?? null, timer: null, delay: hubDeps.watchMinMs, last: now, running: false });
  // Starting from what the tab read (`sig`), the first read can wait; without it, the first read only notes where the
  // conversation is, so it is made at once.
  scheduleWatch(h, statusId, sig ? hubDeps.watchMinMs : 0);
  return { ok: true };
}

function scheduleWatch(h: Hub, statusId: string, wait: number) {
  const w = h.watched.get(statusId);
  if (!w) return;
  if (w.timer) clearTimeout(w.timer);
  w.timer = null;
  if (h.closed || h.readers <= 0) return;
  w.timer = setTimeout(() => { w.timer = null; void checkConversation(h, statusId); }, wait);
  (w.timer as { unref?: () => void }).unref?.();
}

async function checkConversation(h: Hub, statusId: string) {
  const w = h.watched.get(statusId);
  if (!w || w.running || h.closed) return;
  // The lease ran out: no tab has it open any more.
  if (!stillWatched(w, hubDeps.now())) { h.watched.delete(statusId); return; }
  w.running = true;
  w.last = hubDeps.now();
  let changed = false;
  try {
    // Before reading as the owner: their grant must still stand (as after the read, and for every other event).
    if (h.authority && !(await liveMayPublish(h.authority))) { close(h); return; }
    if (h.closed || h.watched.get(statusId) !== w) return;
    const sig = await hubDeps.context(h.userId, statusId).catch(() => null);
    if (h.closed || h.watched.get(statusId) !== w) return;
    // As every other event this hub appends: only while the owner's grant still stands (#371).
    if (sig !== null && h.authority && !(await liveMayPublish(h.authority))) { close(h); return; }
    if (h.closed || h.watched.get(statusId) !== w) return;
    if (sig === 'gone') { append(h, { type: 'thread', statusId, gone: true }); h.watched.delete(statusId); return; }
    if (sig !== null) {
      changed = w.sig !== null && sig !== w.sig;
      if (changed) append(h, { type: 'thread', statusId });
      w.sig = sig;
    }
  } finally {
    w.running = false;
    w.delay = changed ? hubDeps.watchMinMs : Math.min(hubDeps.watchMaxMs, Math.round(w.delay * 1.5));
    if (h.watched.get(statusId) === w) scheduleWatch(h, statusId, w.delay);
  }
}

/** `body`, calling `done` once however it ends: read to the end, failed partway, or cancelled by the reader. */
export function releaseOnEnd(
  body: ReadableStream<Uint8Array>, done: () => void, ownerWithdrawal?: AbortSignal,
  authorizeChunk?: () => Promise<boolean>,
): ReadableStream<Uint8Array> {
  const upstream = body.getReader();
  let ended = false;
  let downstream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const finish = () => {
    if (ended) return false;
    ended = true;
    ownerWithdrawal?.removeEventListener('abort', withdraw);
    done();
    return true;
  };
  const withdraw = () => {
    if (!finish()) return;
    // Do not wait for the backing Durable Stream to acknowledge close.
    void upstream.cancel().catch(() => undefined);
    // close() would let already-enqueued private chunks drain. error()
    // discards that queue, so authorization withdrawal cannot replay it.
    try { downstream?.error(new Error('Atlas live owner authorization withdrawn')); }
    catch { /* already cancelled */ }
  };
  return new ReadableStream<Uint8Array>({
    start(c) {
      downstream = c;
      ownerWithdrawal?.addEventListener('abort', withdraw, { once: true });
      if (ownerWithdrawal?.aborted) withdraw();
    },
    async pull(c) {
      if (ended) return;
      try {
        const r = await upstream.read();
        if (ended) return; // withdrawal may race with the pending read
        if (r.done) { finish(); c.close(); return; }
        if (authorizeChunk) {
          let allowed = false;
          try { allowed = await authorizeChunk() === true; }
          catch { /* any SQL error is a refusal */ }
          if (!allowed) { withdraw(); return; }
        }
        if (ended) return; // withdrawal could have arrived while SQL awaited
        c.enqueue(r.value);
      } catch (e) {
        if (ended) return;
        finish();
        c.error(e);
      }
    },
    cancel(reason) {
      if (!finish()) return;
      return upstream.cancel(reason);
    },
  }, { highWaterMark: 0 }); // never prefetch a private chunk without demand
}

/** Opens a Fedizen connection for the hub. `renewal`: a planned one, opened before the old one is closed. */
function connect(h: Hub, renewal = false) {
  if (h.closed) return;
  const gen = ++h.gen;
  const reconnecting = h.attempt > 0;
  let ended = false;
  h.upstreams.set(gen, () => undefined); // until open() returns its closer
  const closeThis = hubDeps.open(h.userId, e => {
    if (h.closed || !h.upstreams.has(gen)) return;
    if (e.type === 'ready') {
      if (reconnecting && !renewal) append(h, { type: 'resync' });
      h.attempt = 0;
      // Posts from Fedizen's side, or from the hub's own Home checks: either way, tabs get them on the stream.
      if (e.posts === true) stopPolling(h); else startPolling(h);
      h.posts = true;
      e = { ...e, posts: true, ...(h.poll.on ? { checked: true } : {}) };
      h.connectedAt = hubDeps.now();
      // The renewal is up: the older connections go, after a short overlap so nothing between them is missed.
      for (const [g, c] of h.upstreams) if (g !== gen) {
        h.overlapUntil = hubDeps.now() + hubDeps.overlapMs;
        setTimeout(() => { h.upstreams.delete(g); try { c(); } catch { /* gone */ } }, hubDeps.overlapMs);
      }
    }
    if (e.type === 'post' || e.type === 'delete') passOn(h, e); else append(h, e);
    if (e.type === 'off') close(h);
  }, () => {
    if (ended) return;
    ended = true;
    const wasCurrent = h.upstreams.has(gen) && gen === h.gen;
    h.upstreams.delete(gen);
    // An older connection closed after a renewal, or the hub is gone: nothing to do.
    if (h.closed || !wasCurrent) return;
    if (idle(h, hubDeps.now())) { close(h); return; }
    const wait = BACKOFF_MS[Math.min(h.attempt, BACKOFF_MS.length - 1)];
    h.attempt++;
    h.retry = setTimeout(() => { h.retry = null; connect(h); }, wait);
  }, h.authority ?? undefined);
  if (h.upstreams.has(gen)) h.upstreams.set(gen, closeThis); else { try { closeThis(); } catch { /* gone */ } }
}

/** A fresh stream for the hub: new events go there; the old one says where (`rotate`) and closes. Same connection. */
function rotate(h: Hub, cfg: { base: string; token: string }) {
  const old = { id: h.id, stream: h.stream, ready: h.ready };
  const id = crypto.randomUUID();
  const next = newStream(cfg, id);
  h.id = id; h.stream = next.stream; h.ready = next.ready; h.createdAt = hubDeps.now();
  byId.delete(old.id); byId.set(id, h);
  next.ready.catch(() => { if (h.stream === next.stream) close(h); });
  void old.ready.then(() => old.stream.append(JSON.stringify({ type: 'rotate' }))).then(() => old.stream.close()).catch(() => undefined);
}

let config: { base: string; token: string } | null = null;

/**
 * Not read for IDLE_MS: no tab has had it open since. A tab still reading keeps it (an SSE read can stay open for a
 * long time), up to a bound in case a read's end went unnoticed.
 */
const idle = (h: Hub, now: number) => now - h.lastRead > (h.readers > 0 ? 2 * ROTATE_MS : IDLE_MS);

let discoverySweep:Promise<void>|null=null;
function reconcileDiscoveryHubs(){
  if(discoverySweep||!hubs.size||!ingestionLiveEnabled())return;
  const task=readIngestionLiveRevision().then(revision=>{
    for(const h of hubs.values()){
      if(h.closed||h.discoveryRevision===revision)continue;
      h.discoveryRevision=revision;
      // Public revision metadata only. Existing owner stream admission and
      // read fences remain authoritative; this cannot grant access to posts.
      append(h,{type:'discovery-revision',revision});
    }
  }).catch(()=>undefined).finally(()=>{if(discoverySweep===task)discoverySweep=null;});
  discoverySweep=task;
}

function sweep() {
  const now = hubDeps.now();
  for (const h of [...hubs.values()]) {
    if (idle(h, now)) { close(h); continue; }
    if (config && now - h.createdAt > ROTATE_MS) rotate(h, config);
    if (h.connectedAt && now - h.connectedAt > RENEW_MS && h.upstreams.size === 1 && !h.retry) { h.connectedAt = now; connect(h, true); }
  }
  reconcileDiscoveryHubs();
  if (!hubs.size && sweeper) { clearInterval(sweeper); sweeper = null; }
}

/** This person's hub, started if there's none: its id and where the browser reads it. */
export function hubFor(
  cfg: DurableConfig, userId: string, authority?: LiveOwnerAuthority,
): { id: string; streamUrl: string; posts: boolean | null } {
  config = cfg;
  if (ownerWitnessEnabled()) ensureLiveOwnerGrantSignal();
  if (ownerWitnessEnabled() && (!authority?.generation || !authority?.fingerprint))
    throw new Error('Canonical live owner grant required');
  let h = hubs.get(userId);
  // Reconnecting even with a reissued identical bearer must not authorize
  // replay from a hub tied to the prior OAuth consent generation.
  if (h && !h.closed && ownerWitnessEnabled() &&
      (h.authority?.generation !== authority?.generation ||
       h.authority?.fingerprint !== authority?.fingerprint)) {
    close(h);
    h = undefined;
  }
  if (!h || h.closed) {
    const id = crypto.randomUUID();
    const { stream, ready } = newStream(cfg, id);
    h = {
      id, userId, authority: authority ?? null,
      lastRead: hubDeps.now(), createdAt: hubDeps.now(), stream, ready, upstreams: new Map(), gen: 0, connectedAt: 0,
      attempt: 0, retry: null, closed: false, posts: null, overlapUntil: 0, recent: new Set(),
      readers: 0, readerWithdrawals: new Set(), poll: { on: false, timer: null, delay: POLL_MIN_MS, last: 0, seen: null, running: false }, watched: new Map(),
    };
    const hub = h;
    // A stream that can't be made: the hub is closed and the browser falls back to /api/live.
    ready.catch(() => { if (hub.ready === ready) close(hub); });
    hubs.set(userId, h);
    byId.set(id, h);
    connect(h);
    sweeper ??= setInterval(sweep, SWEEP_MS);
    (sweeper as { unref?: () => void }).unref?.();
  }
  h.lastRead = hubDeps.now();
  return { id: h.id, streamUrl: hubReadPath(h.id), posts: h.posts };
}

/**
 * hubFor, once its stream exists on the stream server (at most `waitMs`): null when it couldn't be made, so the
 * browser uses /api/live this time rather than a hub nobody can read.
 */
export async function readyHubFor(
  cfg: DurableConfig, userId: string, waitMs = 3_000, authority?: LiveOwnerAuthority,
): Promise<ReturnType<typeof hubFor> | null> {
  // A local moderation mutation rotates the read epoch without changing
  // OAuth consent. An existing hub pinned to that old epoch must not be
  // resurrected merely because a NEW canonical owner witness now passes.
  if (ownerWitnessEnabled()) {
    const previous = hubs.get(userId);
    if (previous && !previous.closed &&
        (!previous.authority || !(await liveMayPublish(previous.authority))))
      close(previous);
  }
  const r = hubFor(cfg, userId, authority);
  const h = byId.get(r.id);
  if (!h) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ok = await Promise.race([h.ready.then(() => true, () => false), new Promise<boolean>(res => { timer = setTimeout(() => res(false), waitMs); })]);
  clearTimeout(timer);
  return ok && !h.closed ? { id: h.id, streamUrl: hubReadPath(h.id), posts: h.posts } : null;
}

/**
 * Retire only this owner's active hub and stream ID on local grant changes.
 * Existing readers are ended when their Durable Stream closes; fresh reads of
 * the old ID return 404. Never close a different owner's stream.
 * Cross-replica hubs still require durable owner authorization (#325).
 */
export function closeHubForOwner(userId: string): boolean {
  const h = hubs.get(userId);
  if (!h || h.closed) return false;
  close(h);
  return true;
}
/** A delayed remote revoke may retire OLD consent, never a newly issued hub. */
export function closeHubForGeneration(userId: string, oldGeneration: string): boolean {
  const h = hubs.get(userId);
  if (!h || h.closed || h.authority?.generation !== oldGeneration) return false;
  close(h); // aborts this replica's active readers before stream I/O
  return true;
}
onLocalOwnerConnectionChange(closeHubForOwner);

// An invalidation is only a hint to discard permissions, never an allow
// decision or a policy payload. Reuse the active owner's existing stream.
onModerationInvalidated(ownerId => {
  const h = hubs.get(ownerId);
  if (!h || h.closed) return;
  void (async () => {
    if (ownerWitnessEnabled() && (!h.authority || !(await liveMayPublish(h.authority)))) {
      close(h);
      return;
    }
    if (!h.closed && hubs.get(ownerId) === h) append(h, { type: 'moderation' });
  })().catch(() => close(h));
});
onRemoteGrantRetirement(({ ownerId, previousGeneration }) => {
  closeHubForGeneration(ownerId, previousGeneration);
});

/** Whether `id` is this person's open hub; marks it read. */
export function touchHub(userId: string, id: string, authority?: LiveOwnerAuthority): boolean {
  const h = byId.get(id);
  if (!h || h.closed || h.userId !== userId) return false;
  if (ownerWitnessEnabled() &&
      (!authority?.generation || h.authority?.generation !== authority.generation ||
       !authority.fingerprint || h.authority?.fingerprint !== authority.fingerprint))
    return false;
  h.lastRead = hubDeps.now();
  return true;
}

/**
 * A retained stream can outlive a local moderation/read-epoch change while
 * its OAuth generation is unchanged. New current owner authority alone does
 * NOT authorize replaying that old stream. Validate the hub's ORIGINAL
 * authority before admitting a direct /api/live-stream/:hubId read.
 *
 * The guard is default-OFF with the existing SQL rollout flag; no extra RPC
 * is made on the ordinary path. An awaited check cannot resurrect an old ID:
 * touchHub tests byId and closed state again on completion.
 */
export async function authorizedTouchHub(
  userId: string, id: string, current?: LiveOwnerAuthority,
): Promise<boolean> {
  const h = byId.get(id);
  if (!h || h.closed || h.userId !== userId) return false;
  if (ownerWitnessEnabled()) {
    if (!current?.generation || !current.fingerprint ||
        !h.authority?.generation || !h.authority.fingerprint ||
        h.authority.generation !== current.generation ||
        h.authority.fingerprint !== current.fingerprint)
      return false;
    if (!(await liveMayPublish(h.authority))) {
      close(h); // also abort already-active readers on this replica
      return false;
    }
  }
  return touchHub(userId, id, current);
}

/** For tests. */
export function _resetHubs() {
  for (const h of [...hubs.values()]) close(h);
  hubs.clear();
  byId.clear();
  if (sweeper) { clearInterval(sweeper); sweeper = null; }
}
export const _sweep = sweep;
