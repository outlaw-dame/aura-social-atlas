import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { _resetFedizenRequestStages, _stagesInternals, fedizenRequestStages } from '../src/lib/fedizen-request-stages.server';

afterEach(() => _resetFedizenRequestStages());

describe('where pending Fedizen requests are when reads pause', () => {
  test('by stage, with the oldest wait in each; stale entries let go', () => {
    const now = 1_000_000;
    _stagesInternals.requests.set({}, { at: now - 12_000, sent: false, answered: false });
    _stagesInternals.requests.set({}, { at: now - 3_000, sent: false, answered: false });
    _stagesInternals.requests.set({}, { at: now - 11_000, sent: true, answered: false });
    _stagesInternals.requests.set({}, { at: now - 6 * 60_000, sent: true, answered: false });
    const s = fedizenRequestStages(now);
    expect(s.pending).toEqual({ 'waiting for a connection': { count: 2, oldestMs: 12_000 }, 'sent, waiting for an answer': { count: 1, oldestMs: 11_000 } });
    expect(_stagesInternals.requests.size).toBe(3);
    expect(s).toMatchObject({ connecting: 0, connectErrors: 0, secondsSinceLastConnect: null });
  });
  test('the requests that timed out are kept by stage for a minute, so the pause log has them', async () => {
    const dc = await import('node:diagnostics_channel');
    const { watchFedizenRequests } = await import('../src/lib/fedizen-request-stages.server');
    await watchFedizenRequests();
    const a = { origin: 'https://fedizen.net' }, b = { origin: 'https://fedizen.net' }, other = { origin: 'https://elsewhere.example' };
    for (const r of [a, b, other]) dc.channel('undici:request:create').publish({ request: r });
    dc.channel('undici:client:sendHeaders').publish({ request: b });
    for (const r of [a, b, other]) dc.channel('undici:request:error').publish({ request: r, error: new Error('timeout') });
    const s = fedizenRequestStages();
    expect(s.pending).toEqual({});
    expect(Object.fromEntries(Object.entries(s.failedLastMinute).map(([k, v]) => [k, v!.count]))).toEqual({ 'waiting for a connection': 1, 'sent, waiting for an answer': 1 });
    expect(fedizenRequestStages(Date.now() + 61_000).failedLastMinute).toEqual({});
  });
  test('logged with each pause, never with paths or headers', () => {
    const src = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    expect(src).toContain('const stages = fedizenRequestStages();');
    expect(src).toContain("console.warn('Fedizen not answering: reads paused', { seconds: BREAKER.pauseMs / 1000, stages });");
    expect(src).toContain('if (freshConnectionsIfStalled()) { reopenFedizenReads();');
    const mod = readFileSync('src/lib/fedizen-request-stages.server.ts', 'utf8');
    expect(mod).not.toMatch(/\.path\b|headers\)/);
  });
});

describe('fetches that never reach the network', () => {
  const key = Symbol.for('undici.globalDispatcher.1');
  const g = globalThis as Record<symbol, unknown>;
  test('a fresh connection pool when fetches start and none reach the network; at most once in 10 minutes', async () => {
    const m = await import('../src/lib/fedizen-request-stages.server');
    m._resetFedizenRequestStages();
    const real = g[key];
    let closed = 0;
    class FakeAgent { close() { closed++; return Promise.resolve(); } }
    const old = new FakeAgent();
    g[key] = old;
    try {
      m.noteFedizenFetch();
      expect(m.freshConnectionsIfStalled()).toBe(false); // one fetch isn't a stall
      m.noteFedizenFetch();
      const s = m.fedizenRequestStages();
      expect(s.fetchesLastMinute).toBe(2);
      expect(s.reachedNetworkLastMinute).toBe(0);
      expect(m.freshConnectionsIfStalled()).toBe(true);
      expect(g[key]).not.toBe(old);
      expect(g[key]).toBeInstanceOf(FakeAgent);
      expect(closed).toBe(1);
      expect(m.freshConnectionsIfStalled()).toBe(false); // not again within 10 minutes
    } finally { g[key] = real; m._resetFedizenRequestStages(); }
  });
  test("Fedizen's pool read from Node's fetch dispatcher; none without one", async () => {
    const m = await import('../src/lib/fedizen-request-stages.server');
    const real = g[key];
    const kClients = Symbol('clients');
    const pool = { stats: { connected: 2, free: 0, pending: 3, queued: 3, running: 0, size: 3 }, [kClients]: [{}, {}] };
    g[key] = { [Symbol('clients')]: new Map([['https://fedizen.net', { dispatcher: pool }]]) };
    // The agent's map is found by its symbol's name, as Node's undici names it.
    Object.defineProperty(pool, Symbol('clients'), { value: [{}, {}] });
    try {
      expect(m.fedizenPool()).toEqual({ connected: 2, free: 0, pending: 3, queued: 3, running: 0, size: 3, clients: 2 });
      g[key] = undefined;
      expect(m.fedizenPool()).toBeNull();
    } finally { g[key] = real; }
  });
});
