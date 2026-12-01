import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, test } from 'bun:test';

const { liveStream, liveDeps, openUpstream, closeLiveUpstreamsForOwner } = await import('../src/lib/live.server');
const { localOwnerConnectionChanged } = await import('../src/lib/owner-connection-change.server');
// No module mocks (they'd leak into other test files): the stream's own seam.
liveDeps.server = async () => ({
  tokenFor: async (uid: string) => (uid === 'u1' ? { access_token: 'secret-token' } : null),
  liveStatus: (s: unknown) => (s && typeof s === 'object' && 'id' in s ? s : null),
}) as never;
// No real WebSockets in tests unless a test brings its own.
liveDeps.openWs = undefined;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
async function readAll(s: ReadableStream<Uint8Array>, until: (t: string) => boolean): Promise<string> {
  const r = s.pipeThrough(new TextDecoderStream()).getReader();
  let out = '';
  for (;;) { const { value, done } = await r.read(); if (done) break; out += value; if (until(out)) { await r.cancel(); break; } }
  return out;
}

describe('owner-scoped live socket withdrawal', () => {
  test('closes only the changed owner and never forwards its late WebSocket frames', async () => {
    const originalServer = liveDeps.server;
    const sockets = new Map<string, {
      emit: (s: string) => void; closed: () => boolean;
    }>();
    liveDeps.server = async () => ({
      tokenFor: async (uid: string) => ({ access_token: 'bearer-' + uid }),
      liveStatus: (status: unknown) => status,
    }) as never;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const owner = new Headers(init?.headers).get('sec-websocket-protocol')!.replace('bearer-', '');
      const listeners: ((e: { data?: unknown }) => void)[] = [];
      let closed = false;
      const ws = {
        accept() {},
        close() { closed = true; },
        addEventListener(type: string, listener: (e: { data?: unknown }) => void) {
          if (type === 'message') listeners.push(listener);
        },
      };
      sockets.set(owner, { emit: s => listeners.forEach(f => f({ data: s })), closed: () => closed });
      return { status: 101, webSocket: ws, body: null } as unknown as Response;
    }) as typeof fetch;
    const a: string[] = [], b: string[] = [];
    let aDone = 0, bDone = 0;
    const stopA = openUpstream('owner-A', e => a.push(e.type), () => { aDone++; });
    const stopB = openUpstream('owner-B', e => b.push(e.type), () => { bDone++; });
    try {
      await new Promise(r => setTimeout(r, 20));
      expect(a).toEqual(['ready']);
      expect(b).toEqual(['ready']);
      localOwnerConnectionChanged('owner-A');
      expect(closeLiveUpstreamsForOwner('owner-A')).toBe(0);
      expect(aDone).toBe(1);
      expect(bDone).toBe(0);
      expect(sockets.get('owner-A')?.closed()).toBe(true);
      expect(sockets.get('owner-B')?.closed()).toBe(false);
      const frame = JSON.stringify({ event: 'delete', payload: 'after-withdrawal' });
      sockets.get('owner-A')?.emit(frame);
      sockets.get('owner-B')?.emit(frame);
      await new Promise(r => setTimeout(r, 5));
      expect(a).toEqual(['ready']);
      expect(b).toContain('delete');
    } finally {
      stopA();
      stopB();
      liveDeps.server = originalServer;
    }
  });
});

describe('Live updates stream', () => {
  test('a pre-aborted HTTP live request never starts a provider lookup or upstream', async () => {
    const oldServer = liveDeps.server;
    let lookedUp = 0;
    liveDeps.server = async () => { lookedUp++; return oldServer(); };
    const abort = new AbortController();
    abort.abort();
    try {
      const reader = liveStream('u1', abort.signal).getReader();
      expect((await reader.read()).done).toBe(true);
      expect(lookedUp).toBe(0);
    } finally {
      liveDeps.server = oldServer;
    }
  });

  test('not connected to Fedizen: says so and ends', async () => {
    const out = await readAll(liveStream('nobody', new AbortController().signal), () => false);
    expect(out).toContain('"type":"off","reason":"not-connected"');
  });
  test('the WebSocket path relays posts and deletes, never the token', async () => {
    const listeners: Record<string, ((e: { data?: unknown }) => void)[]> = {};
    const ws = { accept() {}, close() {}, addEventListener: (t: string, l: (e: { data?: unknown }) => void) => { (listeners[t] ??= []).push(l); } };
    const seen: { url: string; auth: string | null; upgrade: string | null; proto: string | null }[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.push({ url: String(url), auth: h.get('authorization'), upgrade: h.get('upgrade'), proto: h.get('sec-websocket-protocol') });
      return { status: 101, webSocket: ws, body: null } as unknown as Response;
    }) as unknown as typeof fetch;
    const stream = liveStream('u1', new AbortController().signal);
    const reading = readAll(stream, t => t.includes('event: delete'));
    await new Promise(r => setTimeout(r, 20));
    listeners.message.forEach(l => l({ data: JSON.stringify({ stream: ['user'], event: 'update', payload: JSON.stringify({ id: '01A', content: '<p>Hello live</p>', account: { acct: 'ann', display_name: 'Ann' } }) }) }));
    listeners.message.forEach(l => l({ data: JSON.stringify({ event: 'delete', payload: '01B' }) }));
    const out = await reading;
    expect(seen[0]).toEqual({ url: 'https://fedizen.net/api/v1/streaming?stream=user', auth: 'Bearer secret-token', upgrade: 'websocket', proto: 'secret-token' });
    expect(out).toContain('"type":"ready","posts":true');
    expect(out).toContain('event: post');
    expect(out).toContain('Hello live');
    expect(out).toContain('"type":"delete","id":"01B"');
    expect(out).not.toContain('secret-token');
  });
  test('without WebSockets it reads Bonfire SSE: notifications and the unread count', async () => {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (new Headers(init?.headers).get('upgrade')) return new Response('no', { status: 400 });
      return new Response('event: unseen_count\ndata: {"count":2}\n\nevent: notification\ndata: {"title":"Ann liked","url":"https://fedizen.net/x"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    const out = await readAll(liveStream('u1', new AbortController().signal), () => false);
    expect(out).toContain('"type":"ready","posts":false');
    expect(out).toContain('"type":"unseen","count":2');
    expect(out).toContain('event: notification');
    expect(out).not.toContain('Ann liked'); // Bonfire's own text and links aren't passed on
  });
  test("on Node: Fedizen's WebSocket through Atlas's own client, the token only as the subprotocol", async () => {
    globalThis.fetch = (async () => new Response('no upgrade', { status: 400 })) as unknown as typeof fetch;
    const made: { url: string; protocol: string }[] = [];
    const listeners: Record<string, ((e: { data?: unknown }) => void)[]> = {};
    liveDeps.openWs = async () => (url: string, protocol: string) => {
      made.push({ url, protocol });
      setTimeout(() => listeners.open?.forEach(l => l({})), 5);
      return { close() {}, addEventListener(t: string, l: (e: { data?: unknown }) => void) { (listeners[t] ??= []).push(l); } };
    };
    try {
      const reading = readAll(liveStream('u1', new AbortController().signal), t => t.includes('event: delete'));
      await new Promise(r => setTimeout(r, 30));
      listeners.message.forEach(l => l({ data: JSON.stringify({ event: 'delete', payload: '01C' }) }));
      const out = await reading;
      expect(made).toEqual([{ url: 'wss://fedizen.net/api/v1/streaming?stream=user', protocol: 'secret-token' }]);
      expect(out).toContain('"type":"ready","posts":true');
      expect(out).toContain('"type":"delete","id":"01C"');
      expect(out).not.toContain('secret-token');
    } finally {
      liveDeps.openWs = undefined;
    }
  });

  test('on Node: a message that comes with the handshake is kept; a close before then is a failed open, not a ready', async () => {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (new Headers(init?.headers).get('upgrade')) return new Response('no', { status: 400 });
      return new Response('', { headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    // Fires message then open in the same turn, as frames buffered with the 101 can.
    liveDeps.openWs = async () => () => {
      const ls: Record<string, ((e: { data?: unknown }) => void)[]> = {};
      setTimeout(() => {
        ls.message?.forEach(l => l({ data: JSON.stringify({ event: 'delete', payload: '01E' }) }));
        ls.open?.forEach(l => l({}));
      }, 5);
      return { close() {}, addEventListener(t: string, l: (e: { data?: unknown }) => void) { (ls[t] ??= []).push(l); } };
    };
    try {
      const out = await readAll(liveStream('u1', new AbortController().signal), t => t.includes('event: delete'));
      expect(out.indexOf('"type":"ready","posts":true')).toBeLessThan(out.indexOf('"id":"01E"'));
      // Closed straight after the handshake, before Atlas took it: SSE instead, never posts: true.
      liveDeps.openWs = async () => () => {
        const ls: Record<string, ((e: { data?: unknown }) => void)[]> = {};
        setTimeout(() => { ls.close?.forEach(l => l({})); ls.open?.forEach(l => l({})); }, 5);
        return { close() {}, addEventListener(t: string, l: (e: { data?: unknown }) => void) { (ls[t] ??= []).push(l); } };
      };
      const out2 = await readAll(liveStream('u1', new AbortController().signal), () => false);
      expect(out2).toContain('"type":"ready","posts":false');
      expect(out2).not.toContain('"posts":true');
    } finally {
      liveDeps.openWs = undefined;
    }
  });

  test("Bonfire's SSE is read at its own path, /api/v1-bonfire/streaming", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      urls.push(String(url));
      if (new Headers(init?.headers).get('upgrade')) return new Response('no', { status: 400 });
      return new Response('', { headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    await readAll(liveStream('u1', new AbortController().signal), () => false);
    expect(urls).toEqual(['https://fedizen.net/api/v1/streaming?stream=user', 'https://fedizen.net/api/v1-bonfire/streaming']);
  });
  test('pre-handshake Node frames cannot grow an unbounded private-event queue', async () => {
    const oldOpen = liveDeps.openWs;
    const prevFlag = process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'];
    process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'] = 'off';
    let closed = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (new Headers(init?.headers).get('upgrade')) return new Response('no', { status: 400 });
      return new Response('', { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    liveDeps.openWs = async () => () => {
      const listeners: Record<string, ((e: { data?: unknown }) => void)[]> = {};
      const socket = {
        close() { closed++; },
        addEventListener(t: string, cb: (e: { data?: unknown }) => void) {
          (listeners[t] ??= []).push(cb);
        },
      };
      setTimeout(() => {
        for (let i = 0; i < 34; i++) {
          for (const cb of listeners.message ?? []) cb({ data: JSON.stringify({ event: 'delete', payload: String(i) }) });
        }
        for (const cb of listeners.open ?? []) cb({});
      }, 0);
      return socket;
    };
    try {
      const output = await readAll(liveStream('u1', new AbortController().signal), () => false);
      expect(closed).toBeGreaterThan(0);
      expect(output).toContain('"type":"ready","posts":false');
      expect(output).not.toContain('event: delete');
    } finally {
      liveDeps.openWs = oldOpen;
      if (prevFlag === undefined) delete process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'];
      else process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'] = prevFlag;
    }
  });

  test('an oversized unfinished provider SSE event is terminated without retaining its payload', async () => {
    const source = readFileSync('src/lib/live.server.ts', 'utf8');
    expect(source).toContain('MAX_SSE_PARSE_BUFFER = 1_000_000');
    expect(source).toContain('clearTimeout(handshakeTimer)');
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (new Headers(init?.headers).get('upgrade')) return new Response('no', { status: 400 });
      return new Response('x'.repeat(1_000_100), { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    const output = await readAll(liveStream('u1', new AbortController().signal), () => false);
    expect(output).toContain('"type":"ready","posts":false');
    expect(output).not.toContain('xxxxxxxxxxxxxxxxxxxxxxxxxxxx');
  });

});
