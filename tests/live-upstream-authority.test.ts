import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { liveDeps, openUpstream } from '../src/lib/live.server';
import { grantSha256 } from '../src/lib/fedizen-rate-limit';
import type { LiveOwnerAuthority } from '../src/lib/live-owner-authority.server';

const G1 = '33333333-3333-4333-8333-333333333333';
const G2 = '44444444-4444-4444-8444-444444444444';
type TestSocket = { send(frame: string): void; closed(): boolean };
const sockets = new Map<string, TestSocket>();
const original = { fetch: globalThis.fetch, server: liveDeps.server, openWs: liveDeps.openWs };
const oldFlag = process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'];
async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (ready()) return;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error('Expected live event condition was not reached');
}
let network = 0;
let connected = new Map<string, { access_token: string; cache_generation: string }>();
const verified = async (uid: string, allowed: () => boolean): Promise<LiveOwnerAuthority> => ({
  generation: connected.get(uid)!.cache_generation,
  fingerprint: await grantSha256(connected.get(uid)!.access_token),
  mayPublish: async () => allowed(),
});

beforeEach(() => {
  network = 0; sockets.clear();
  connected = new Map([
    ['owner-a', { access_token: 'token-A', cache_generation: G1 }],
    ['owner-b', { access_token: 'token-B', cache_generation: G2 }],
  ]);
  process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'] = 'verified';
  liveDeps.openWs = undefined;
  liveDeps.server = async () => ({
    tokenFor: async (uid: string) => connected.get(uid) ?? null,
    liveStatus: (v: unknown) => v,
  }) as never;
  globalThis.fetch = (async (_input: string, init?: RequestInit) => {
    network++;
    const bearer = new Headers(init?.headers).get('sec-websocket-protocol') ?? '';
    const listeners: Record<string, ((e: { data?: unknown }) => void)[]> = {};
    let isClosed = false;
    const socket = {
      accept() {},
      close() { isClosed = true; },
      addEventListener(type: string, fn: (e: { data?: unknown }) => void) {
        (listeners[type] ??= []).push(fn);
      },
    };
    sockets.set(bearer, {
      send(frame) { for (const fn of listeners.message ?? []) fn({ data: frame }); },
      closed: () => isClosed,
    });
    return { status: 101, webSocket: socket, body: null } as unknown as Response;
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = original.fetch;
  liveDeps.server = original.server;
  liveDeps.openWs = original.openWs;
  if (oldFlag === undefined) delete process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'];
  else process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'] = oldFlag;
});

describe('private provider stream canonical grant witness', () => {
  test('no provider egress when a captured token disagrees with the witnessed owner', async () => {
    const events: string[] = [];
    const wrong = await verified('owner-a', () => true);
    wrong.fingerprint = await grantSha256('another-token');
    let ended = 0;
    const close = openUpstream('owner-a', e => events.push(e.type), () => ended++, wrong);
    await until(() => ended === 1);
    expect(network).toBe(0);
    expect(events).toEqual(['off']);
    expect(ended).toBe(1);
    close();
  });

  test('remote withdrawal denies later personal events for A while B continues', async () => {
    let allowA = true;
    let allowB = true;
    const a = await verified('owner-a', () => allowA);
    const b = await verified('owner-b', () => allowB);
    const gotA: string[] = [], gotB: string[] = [];
    let doneA = 0, doneB = 0;
    const stopA = openUpstream('owner-a', e => gotA.push(e.type), () => doneA++, a);
    const stopB = openUpstream('owner-b', e => gotB.push(e.type), () => doneB++, b);
    try {
      await until(() => network === 2 && gotA.includes('ready') && gotB.includes('ready'));
      expect(network).toBe(2);
      expect(gotA).toEqual(['ready']);
      expect(gotB).toEqual(['ready']);
      allowA = false; // canonical deletion committed by a separate process
      const frame = JSON.stringify({ event: 'delete', payload: 'protected-post' });
      sockets.get('token-A')!.send(frame);
      sockets.get('token-B')!.send(frame);
      await until(() => gotA.includes('off') && gotB.includes('delete'));
      expect(gotA).toEqual(['ready', 'off']);
      expect(gotB).toContain('delete');
      expect(doneA).toBe(1);
      expect(doneB).toBe(0);
      expect(sockets.get('token-A')!.closed()).toBe(true);
      expect(sockets.get('token-B')!.closed()).toBe(false);
      allowB = false;
    } finally { stopA(); stopB(); }
  });

  test('a canonical witness exception after the handshake suppresses the payload', async () => {
    let refuse = false;
    const guard = await verified('owner-a', () => {
      if (refuse) throw new Error('SQL timed out');
      return true;
    });
    const emitted: string[] = [];
    const stop = openUpstream('owner-a', e => emitted.push(e.type), () => {}, guard);
    try {
      await until(() => emitted.includes('ready'));
      expect(emitted).toEqual(['ready']);
      refuse = true;
      sockets.get('token-A')!.send(JSON.stringify({ event: 'delete', payload: 'private' }));
      await until(() => emitted.includes('off'));
      expect(emitted).toEqual(['ready', 'off']);
    } finally { stop(); }
  });
});
