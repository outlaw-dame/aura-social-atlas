import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { _resetHubs, _sweep, closeHubForOwner, hubDeps, hubFor, IDLE_MS, readerOpened, releaseOnEnd, readyHubFor, RENEW_MS, ROTATE_MS, STREAM_TTL_SECONDS, touchHub, watchConversation, WATCH_LEASE_MS, WATCH_MAX } from '../src/lib/live-hub.server';
import type { FedizenPost } from '../src/lib/fedizen-feed';
import type { Outgoing } from '../src/lib/live.server';
import { hubUrl } from '../src/components/social/LiveUpdates';

const cfg = { base: 'http://streams.internal:4437/v1/stream', token: 't'.repeat(40) };

// A stream that records what's appended, and an upstream the test drives.
type Fake = { url: string; created?: unknown; appended: Outgoing[]; closed: boolean };
let streams: Fake[] = [];
let upstreams: { userId: string; out: (e: Outgoing) => void; done: () => void; closed: boolean }[] = [];
let now = 0;
const realOpen = hubDeps.open, realStream = hubDeps.stream, realNow = hubDeps.now, realHome = hubDeps.home, realEnrich = hubDeps.enrich, realContext = hubDeps.context;

beforeEach(() => {
  streams = []; upstreams = []; now = 1_000_000;
  hubDeps.now = () => now;
  hubDeps.stream = ((url: string) => {
    const f: Fake = { url, appended: [], closed: false };
    streams.push(f);
    return {
      create: async (o: unknown) => { f.created = o; },
      append: async (body: string) => { f.appended.push(JSON.parse(body)); },
      close: async () => { f.closed = true; return { finalOffset: 'x' }; },
    } as never;
  }) as never;
  hubDeps.open = ((userId: string, out: (e: Outgoing) => void, done: () => void) => {
    const u = { userId, out, done, closed: false };
    upstreams.push(u);
    return () => { u.closed = true; };
  }) as never;
});
afterEach(() => { _resetHubs(); hubDeps.open = realOpen; hubDeps.stream = realStream; hubDeps.now = realNow; hubDeps.home = realHome; hubDeps.enrich = realEnrich; hubDeps.pollMinMs = 30_000; hubDeps.pollMaxMs = 120_000; hubDeps.context = realContext; hubDeps.watchMinMs = 20_000; hubDeps.watchMaxMs = 120_000; });
const tick = () => new Promise(r => setTimeout(r, 5));

describe('one live hub per person, on a Durable Stream', () => {
  test('one Fedizen connection however many tabs ask; events go on the stream in order', async () => {
    const a = hubFor(cfg, 'u1'), b = hubFor(cfg, 'u1');
    expect(a.id).toBe(b.id);
    expect(upstreams.length).toBe(1);
    expect(a.streamUrl).toBe(`/api/live-stream/${a.id}`);
    expect(streams[0].url).toBe(`${cfg.base}/live/${a.id}`);
    expect(streams[0].created).toEqual({ contentType: 'application/json', ttlSeconds: STREAM_TTL_SECONDS });
    upstreams[0].out({ type: 'ready', posts: true });
    upstreams[0].out({ type: 'delete', id: '01B' });
    upstreams[0].out({ type: 'notification' });
    await tick();
    expect(streams[0].appended.map(e => e.type)).toEqual(['ready', 'delete', 'notification']);
    expect(hubFor(cfg, 'u1').posts).toBe(true);
    // Another person: their own hub.
    expect(hubFor(cfg, 'u2').id).not.toBe(a.id);
  });

  test('a connection change immediately retires only that owner\'s hub, stream and upstream', async () => {
    const first = hubFor(cfg, 'u1');
    const other = hubFor(cfg, 'u2');
    upstreams[0].out({ type: 'ready', posts: true });
    upstreams[1].out({ type: 'ready', posts: true });
    await tick();
    expect(closeHubForOwner('u1')).toBe(true);
    expect(closeHubForOwner('u1')).toBe(false);
    expect(touchHub('u1', first.id)).toBe(false);
    expect(touchHub('u2', other.id)).toBe(true);
    expect(upstreams[0].closed).toBe(true);
    expect(upstreams[1].closed).toBe(false);
    await tick();
    expect(streams[0].closed).toBe(true);
    expect(streams[1].closed).toBe(false);
    upstreams[0].out({ type: 'delete', id: 'late' });
    await tick();
    expect(streams[0].appended.some(e => e.type === 'delete')).toBe(false);
  });

  test('only its own person can read a hub', () => {
    const { id } = hubFor(cfg, 'u1');
    expect(touchHub('u1', id)).toBe(true);
    expect(touchHub('u2', id)).toBe(false);
    expect(touchHub('u1', crypto.randomUUID())).toBe(false);
  });

  test("Fedizen's side drops while it's read: reconnects, and says resync before the new ready", async () => {
    hubFor(cfg, 'u1');
    upstreams[0].out({ type: 'ready', posts: true });
    upstreams[0].done();
    await new Promise(r => setTimeout(r, 2_100));
    expect(upstreams.length).toBe(2);
    upstreams[1].out({ type: 'ready', posts: true });
    await tick();
    expect(streams[0].appended.map(e => e.type)).toEqual(['ready', 'resync', 'ready']);
  }, 5_000);

  test('not read for IDLE_MS: Fedizen connection and stream closed, and the hub is gone', async () => {
    const { id } = hubFor(cfg, 'u1');
    now += IDLE_MS + 1;
    _sweep();
    await tick();
    expect(upstreams[0].closed).toBe(true);
    expect(streams[0].closed).toBe(true);
    expect(touchHub('u1', id)).toBe(false);
    expect(hubFor(cfg, 'u1').id).not.toBe(id);
  });

  test('no Fedizen connection: off goes on the stream and the hub closes', async () => {
    const { id } = hubFor(cfg, 'u1');
    upstreams[0].out({ type: 'off', reason: 'not-connected' });
    await tick();
    expect(streams[0].appended).toEqual([{ type: 'off', reason: 'not-connected' }]);
    expect(streams[0].closed).toBe(true);
    expect(touchHub('u1', id)).toBe(false);
  });
});

describe('hardening', () => {
  test('an append that fails closes the hub, so readers come back and catch up', async () => {
    const { id } = hubFor(cfg, 'u1');
    upstreams[0].out({ type: 'ready', posts: true });
    await tick();
    // The stream server stops taking appends.
    streams[0].appended.push = () => { throw new Error('stream server gone'); };
    upstreams[0].out({ type: 'notification' });
    await tick();
    expect(touchHub('u1', id)).toBe(false);
    expect(upstreams[0].closed).toBe(true);
  });

  test('every ROTATE_MS the hub moves to a fresh stream: rotate on the old one, new events on the new', async () => {
    const first = hubFor(cfg, 'u1');
    upstreams[0].out({ type: 'ready', posts: true });
    await tick();
    now += ROTATE_MS + 1;
    hubFor(cfg, 'u1'); // a read: still active
    _sweep();
    await tick();
    upstreams[0].out({ type: 'notification' });
    await tick();
    const second = hubFor(cfg, 'u1');
    expect(second.id).not.toBe(first.id);
    expect(streams[0].appended.map(e => e.type)).toEqual(['ready', 'rotate']);
    expect(streams[0].closed).toBe(true);
    expect(streams[1].appended.map(e => e.type)).toEqual(['notification']);
    // Moving streams isn't a gap: no resync anywhere.
    expect([...streams[0].appended, ...streams[1].appended].some(e => e.type === 'resync')).toBe(false);
    expect(touchHub('u1', first.id)).toBe(false);
    expect(touchHub('u1', second.id)).toBe(true);
  });

  test('every RENEW_MS a new Fedizen connection comes up before the old goes; nothing twice, no resync', async () => {
    hubDeps.overlapMs = 30;
    try {
      hubFor(cfg, 'u1');
      upstreams[0].out({ type: 'ready', posts: true });
      await tick();
      now += RENEW_MS + 1;
      hubFor(cfg, 'u1');
      _sweep();
      expect(upstreams.length).toBe(2);
      upstreams[1].out({ type: 'ready', posts: true });
      // The same post from both while they overlap: once on the stream.
      upstreams[0].out({ type: 'post', post: { id: 'p1' } });
      upstreams[1].out({ type: 'post', post: { id: 'p1' } });
      await new Promise(r => setTimeout(r, 60));
      expect(upstreams[0].closed).toBe(true);
      upstreams[0].done(); // the old one closing doesn't start a reconnect
      upstreams[1].out({ type: 'delete', id: 'p9' });
      await tick();
      expect(streams[0].appended.map(e => e.type)).toEqual(['ready', 'ready', 'post', 'delete']);
      expect(upstreams.length).toBe(2);
    } finally {
      hubDeps.overlapMs = 10_000;
    }
  });
});

describe('overlap de-duplication', () => {
  test('the same edit from both connections is kept once; a later, different edit of the post is kept too', async () => {
    hubDeps.overlapMs = 30;
    try {
      hubFor(cfg, 'u1');
      upstreams[0].out({ type: 'ready', posts: true });
      await tick();
      now += RENEW_MS + 1;
      hubFor(cfg, 'u1');
      _sweep();
      upstreams[1].out({ type: 'ready', posts: true });
      const first = { id: 'p1', content: 'one', edited_at: '2026-11-25T10:00:00Z' };
      const second = { id: 'p1', content: 'two', edited_at: '2026-11-25T10:00:05Z' };
      upstreams[0].out({ type: 'post', post: first, edited: true });
      upstreams[1].out({ type: 'post', post: { ...first }, edited: true });
      upstreams[1].out({ type: 'post', post: second, edited: true });
      await tick();
      const edits = streams[0].appended.filter(e => e.type === 'post').map(e => (e.post as { content: string }).content);
      expect(edits).toEqual(['one', 'two']);
    } finally {
      hubDeps.overlapMs = 10_000;
    }
  });
});

describe("Fedizen's side sends no posts: the hub checks Home itself", () => {
  const post = (id: string) => ({ id, text: id }) as unknown as FedizenPost;
  let home: FedizenPost[] = [];
  let reads = 0;
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  beforeEach(() => {
    home = []; reads = 0;
    hubDeps.home = async () => { reads++; return home; };
    // What a tab's check adds (credits, episodes): marked so the test sees it went through.
    hubDeps.enrich = async (_u, posts) => posts.map(p => ({ ...p, enriched: true }) as FedizenPost);
    hubDeps.pollMinMs = 20; hubDeps.pollMaxMs = 40;
  });

  test('new Home posts go on the stream, oldest first, once; tabs are told posts come', async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    home = [post('p2'), post('p1')];
    upstreams[0].out({ type: 'ready', posts: false });
    await wait(10);
    expect(reads).toBe(1); // where Home is now: nothing passed on
    home = [post('p4'), post('p3'), post('p2'), post('p1')];
    await wait(35);
    upstreams[0].out({ type: 'ready', posts: false }); // not a reconnect: just to see the stream so far
    await tick();
    const got = streams[0].appended;
    expect(got[0]).toEqual({ type: 'ready', posts: true, checked: true });
    expect(got.filter(e => e.type === 'post').map(e => (e.post as FedizenPost).id)).toEqual(['p3', 'p4']);
    expect(got.filter(e => e.type === 'post').every(e => (e.post as { enriched?: boolean }).enriched)).toBe(true);
    expect(hubFor(cfg, 'u1').posts).toBe(true);
    // Same page again: nothing twice.
    await wait(60);
    expect(streams[0].appended.filter(e => e.type === 'post').length).toBe(2);
    done();
  });

  test('more new posts than a page holds: resync instead, so tabs check Home', async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    home = [post('a1')];
    upstreams[0].out({ type: 'ready', posts: false });
    await wait(10);
    home = [post('b3'), post('b2'), post('b1')];
    await wait(35);
    expect(streams[0].appended.map(e => e.type)).toEqual(['ready', 'resync']);
    done();
  });

  test('no tab reading: no checks; reading again starts them', async () => {
    const { id } = hubFor(cfg, 'u1');
    upstreams[0].out({ type: 'ready', posts: false });
    await wait(60);
    expect(reads).toBe(0);
    const done = readerOpened('u1', id);
    await wait(10);
    expect(reads).toBe(1);
    done();
    const after = reads;
    await wait(60);
    expect(reads).toBe(after);
  });

  test("when Fedizen's WebSocket sends posts, the hub stops checking", async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    upstreams[0].out({ type: 'ready', posts: false });
    await wait(10);
    upstreams[0].out({ type: 'ready', posts: true });
    const after = reads;
    await wait(60);
    expect(reads).toBe(after);
    expect(streams[0].appended.at(-1)).toEqual({ type: 'ready', posts: true });
    done();
  });

  test('a tab still reading keeps the hub past IDLE_MS', async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    now += IDLE_MS + 1;
    _sweep();
    expect(touchHub('u1', id)).toBe(true);
    done();
    now += IDLE_MS + 1;
    _sweep();
    expect(touchHub('u1', id)).toBe(false);
  });

  test('the read route counts a reader until the read ends, however it ends', async () => {
    const route = readFileSync('src/routes/api/live-stream/$hubId.ts', 'utf8');
    expect(route).toContain('const readerDone = readerOpened(userId, params.hubId, () => ownerAbort.abort());');
    expect(route).toMatch(/request\.signal\.addEventListener\("abort", onClientAbort/);
    expect(route).toContain('releaseOnEnd(res.body, done, ownerAbort.signal, authorizeChunk)');
    const chunk = new Uint8Array([1]);
    const ends: string[] = [];
    // Read to the end.
    const r1 = releaseOnEnd(new ReadableStream({ start(c) { c.enqueue(chunk); c.close(); } }), () => ends.push('end')).getReader();
    while (!(await r1.read()).done) { /* read */ }
    // The stream server drops it partway.
    const r2 = releaseOnEnd(new ReadableStream({ start(c) { c.enqueue(chunk); }, pull(c) { c.error(new Error('reset')); } }), () => ends.push('error')).getReader();
    await r2.read();
    await r2.read().catch(() => undefined);
    // The browser goes away.
    const r3 = releaseOnEnd(new ReadableStream({ start(c) { c.enqueue(chunk); } }), () => ends.push('cancel')).getReader();
    await r3.read();
    await r3.cancel();
    expect(ends).toEqual(['end', 'error', 'cancel']);
  });

  test('hub withdrawal immediately ends an already-open proxied reader and isolates other owners', async () => {
    const own = hubFor(cfg, 'u1');
    const other = hubFor(cfg, 'u2');
    const aborted = new AbortController();
    const done = readerOpened('u1', own.id, () => aborted.abort());
    let cancelled = 0;
    const bytes = new Uint8Array([7]);
    const upstream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.enqueue(new Uint8Array([8])); // must NOT drain after withdrawal
      },
      cancel() { cancelled++; },
    });
    const reader = releaseOnEnd(upstream, done, aborted.signal).getReader();
    expect((await reader.read()).value).toEqual(bytes);
    expect(closeHubForOwner('u1')).toBe(true);
    expect(aborted.signal.aborted).toBe(true);
    await expect(reader.read()).rejects.toThrow('Atlas live owner authorization withdrawn');
    expect(cancelled).toBe(1);
    expect(touchHub('u2', other.id)).toBe(true);
    expect(upstreams[0].closed).toBe(true);
    expect(upstreams[1].closed).toBe(false);
  });

  test('the live read route aborts its in-flight proxy and checked body on withdrawal', () => {
    const route = readFileSync('src/routes/api/live-stream/$hubId.ts', 'utf8');
    expect(route).toContain('readerOpened(userId, params.hubId, () => ownerAbort.abort())');
    expect(route).toContain('AbortSignal.any([request.signal, ownerAbort.signal])');
    expect(route).toContain('if (ownerAbort.signal.aborted)');
    expect(route).toContain('releaseOnEnd(res.body, done, ownerAbort.signal, authorizeChunk)');
  });

  test('readers released by an error leave no phantom: polling stops with the last tab', async () => {
    const { id } = hubFor(cfg, 'u1');
    upstreams[0].out({ type: 'ready', posts: false });
    for (let i = 0; i < 3; i++) {
      const done = readerOpened('u1', id);
      const r = releaseOnEnd(new ReadableStream({ pull(c) { c.error(new Error('reset')); } }), done).getReader();
      await r.read().catch(() => undefined);
    }
    await wait(10);
    const after = reads;
    await wait(60);
    expect(reads).toBe(after);
  });
});

describe('a stream server that does not answer', () => {
  test('no hub is handed out; the browser uses /api/live this time', async () => {
    hubDeps.stream = (() => ({ create: async () => { throw new Error('refused'); }, append: async () => {}, close: async () => ({}) })) as never;
    expect(await readyHubFor(cfg, 'u1', 100)).toBeNull();
    const src = readFileSync('src/components/social/LiveUpdates.tsx', 'utf8');
    expect(src).toMatch(/if \(s\.status === 503\) return 'not-now';/);
  });
  test('a ready hub is handed out with whether posts come', async () => {
    const p = readyHubFor(cfg, 'u1');
    expect((await p)?.streamUrl).toMatch(/^\/api\/live-stream\//);
  });
});

describe('the browser side', () => {
  test("reads only Atlas's own hub route", () => {
    const id = crypto.randomUUID();
    expect(hubUrl(`/api/live-stream/${id}`, 'https://atlas.test/app')).toBe(`https://atlas.test/api/live-stream/${id}`);
    expect(() => hubUrl(`https://evil.test/api/live-stream/${id}`, 'https://atlas.test/')).toThrow();
    expect(() => hubUrl('/api/live-stream/session', 'https://atlas.test/')).toThrow();
  });

  test('resumes from where this tab read; a new hub means catching up the old way', () => {
    const src = readFileSync('src/components/social/LiveUpdates.tsx', 'utf8');
    expect(src).toMatch(/const offset = saved\?\.hub === id \? saved\.offset : rotated \? '-1' : 'now';/);
    expect(src).toMatch(/if \(saved && saved\.hub !== id && !rotated\) resync\(\);/);
    expect(src).toMatch(/save\(user\.id, \{ hub: id, offset: batch\.offset \}\);/);
    expect(src).toMatch(/if \(event === 'resync'\) resync\(\);/);
    // Without streams on the server, /api/live as before.
    expect(src).toMatch(/if \(s\.status === 404\) return 'no';/);
  });

  test('reading a hub checks the person and that it is theirs', () => {
    const route = readFileSync('src/routes/api/live-stream/$hubId.ts', 'utf8');
    expect(route).toMatch(/if \(!session\) return new Response/);
    expect(route).toContain('if (!(await authorizedTouchHub(userId, params.hubId, authority)))');
  });
});

// Fedizen's API has no stream for one conversation, so every open tab read it again every 45 s (two reads each).
describe('open conversations are watched by the hub, once for all tabs', () => {
  const TAB = '00000000-0000-4000-8000-000000000001', TAB2 = '00000000-0000-4000-8000-000000000002';
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  let sig = 'a';
  let reads: string[] = [];
  beforeEach(() => {
    sig = 'a'; reads = [];
    hubDeps.context = async (_u, id) => { reads.push(id); return sig; };
    hubDeps.watchMinMs = 20; hubDeps.watchMaxMs = 40;
  });
  const threads = () => streams[0].appended.filter(e => e.type === 'thread');

  test('a change in its posts goes on the stream as `thread`; no change, nothing', async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    expect(watchConversation('u1', id, 's1', true, TAB, 'a')).toEqual({ ok: true });
    await wait(30);
    expect(reads).toEqual(['s1']);
    expect(threads()).toEqual([]);
    sig = 'b';
    await wait(60);
    expect(threads()).toEqual([{ type: 'thread', statusId: 's1' }]);
    done();
  });

  test('two tabs (or devices) with it open: one watch, one read per check', async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    watchConversation('u1', id, 's1', true, TAB, 'a');
    watchConversation('u1', id, 's1', true, TAB2, 'a');
    await wait(30);
    expect(reads).toEqual(['s1']);
    done();
  });

  test('one tab closing it (or hiding) leaves the watch for the other', async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    watchConversation('u1', id, 's1', true, TAB, 'a');
    watchConversation('u1', id, 's1', true, TAB2, 'a');
    watchConversation('u1', id, 's1', false, TAB);
    await wait(30);
    expect(reads).toEqual(['s1']);
    sig = 'b';
    await wait(60);
    expect(threads()).toEqual([{ type: 'thread', statusId: 's1' }]);
    // The last tab leaving ends it.
    watchConversation('u1', id, 's1', false, TAB2);
    const after = reads.length;
    await wait(60);
    expect(reads.length).toBe(after);
    done();
  });

  test("a tab's lease running out doesn't end another tab's", async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    watchConversation('u1', id, 's1', true, TAB, 'a');
    now += WATCH_LEASE_MS - 10;
    watchConversation('u1', id, 's1', true, TAB2, 'a');
    now += 20; // TAB's lease is over, TAB2's isn't
    await wait(30);
    expect(reads).toEqual(['s1']);
    done();
  });

  test('without what the tab read, the first read only notes where it is', async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    watchConversation('u1', id, 's1', true, TAB);
    await wait(10);
    expect(reads).toEqual(['s1']);
    expect(threads()).toEqual([]);
    done();
  });

  test('gone: said once, and the watch ends', async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    watchConversation('u1', id, 's1', true, TAB, 'a');
    sig = 'gone';
    await wait(80);
    expect(threads()).toEqual([{ type: 'thread', statusId: 's1', gone: true }]);
    expect(reads).toEqual(['s1']);
    done();
  });

  test('no tab reading: no reads; a lease not renewed ends; closing it stops at once', async () => {
    const { id } = hubFor(cfg, 'u1');
    watchConversation('u1', id, 's1', true, TAB, 'a');
    await wait(50);
    expect(reads).toEqual([]);
    const done = readerOpened('u1', id);
    await wait(30);
    expect(reads.length).toBe(1);
    watchConversation('u1', id, 's1', false, TAB);
    const after = reads.length;
    await wait(60);
    expect(reads.length).toBe(after);
    // A lease that runs out: the next check ends the watch instead of reading.
    watchConversation('u1', id, 's2', true, TAB, 'a');
    now += WATCH_LEASE_MS + 1;
    await wait(30);
    expect(reads.filter(r => r === 's2')).toEqual([]);
    done();
  });

  test('when the owner withdraws (the hub closes), watching stops and nothing more is read', async () => {
    const { id } = hubFor(cfg, 'u1');
    const done = readerOpened('u1', id);
    watchConversation('u1', id, 's1', true, TAB, 'a');
    expect(closeHubForOwner('u1')).toBe(true);
    sig = 'b';
    await wait(60);
    expect(reads).toEqual([]);
    expect(watchConversation('u1', id, 's1', true, TAB, 'a')).toEqual({ ok: false, reason: 'no-hub' });
    done();
  });

  test("a withdrawn grant stops the next check before it reads anything", async () => {
    let allowed = true;
    const { id } = hubFor(cfg, 'u1', { generation: 'g1', fingerprint: 'f1', mayPublish: async () => allowed });
    const done = readerOpened('u1', id);
    allowed = false;
    watchConversation('u1', id, 's1', true, TAB, 'a');
    await wait(40);
    expect(reads).toEqual([]);
    done();
  });

  test("a change found after the owner's grant went is never published: the hub closes instead", async () => {
    let allowed = true;
    const { id } = hubFor(cfg, 'u1', { generation: 'g1', fingerprint: 'f1', mayPublish: async () => allowed });
    const done = readerOpened('u1', id);
    watchConversation('u1', id, 's1', true, TAB, 'a');
    allowed = false;
    sig = 'b';
    await wait(60);
    expect(threads()).toEqual([]);
    expect(watchConversation('u1', id, 's1', true, TAB, 'a')).toEqual({ ok: false, reason: 'no-hub' });
    done();
  });

  test("only the person's own open hub, and only so many at once", () => {
    const { id } = hubFor(cfg, 'u1');
    expect(watchConversation('u2', id, 's1', true, TAB)).toEqual({ ok: false, reason: 'no-hub' });
    expect(watchConversation('u1', crypto.randomUUID(), 's1', true, TAB)).toEqual({ ok: false, reason: 'no-hub' });
    for (let i = 0; i < WATCH_MAX; i++) expect(watchConversation('u1', id, `s${i}`, true, TAB, 'a').ok).toBe(true);
    expect(watchConversation('u1', id, 'one-more', true, TAB, 'a')).toEqual({ ok: false, reason: 'too-many' });
  });

  test('the watch route checks the person, the hub and every field', () => {
    const src = readFileSync(new URL('../src/routes/api/live-stream/watch.ts', import.meta.url), 'utf8');
    expect(src).toContain('liveSessionFromRequest(request)');
    expect(src).toContain('currentLiveOwnerAuthority(userId)');
    expect(src).toContain('authorizedTouchHub(userId, hubId, authority)');
    expect(src).toContain('watchConversation(userId, hubId, statusId, on,');
    expect(src).toContain('text.length > 512');
  });
});
