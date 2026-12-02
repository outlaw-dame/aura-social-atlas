import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { resetRateLimitState } from '../src/lib/fedizen-rate-limit';
import { FedizenInstanceBudget } from '../src/lib/fedizen-instance-budget';

beforeEach(resetRateLimitState);
afterEach(resetRateLimitState);

// The historical 15-minute thread cache was retired in #366 because an
// external deletion/audience change cannot be certified by a local epoch.
// Retain the unrelated, useful rate-budget and priority-read regressions.

describe('room in the minute', () => {
  test('roomIn says when a class could send, without taking anything', () => {
    const b = new FedizenInstanceBudget({ perWindow: 2, windowMs: 60_000, priorityReserve: 0, detailShare: 1, waitMs: { priority: 0, ordinary: 0, detail: 0, background: 0 } });
    const t = 1_000_000;
    expect(b.roomIn('ordinary', t)).toBe(0);
    b.take('ordinary', t); b.take('ordinary', t + 10);
    expect(b.roomIn('ordinary', t + 20)).toBe(59_980);
    expect(b.snapshot(t + 20).inWindow).toBe(2);
    b.noteLimited(5_000, t + 20);
    expect(b.roomIn('priority', t + 20)).toBe(5_000);
  });
});

describe('opening a conversation uses the reader\'s share of the minute', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  test('with ordinary and detail reads spent, opening still reads; checking it for new replies waits its turn', async () => {
    const { fedizenGet } = await import('../src/lib/fedizen.server');
    const { fedizenInstanceBudget, FEDIZEN_INSTANCE_BUDGET } = await import('../src/lib/fedizen-instance-budget');
    let calls = 0;
    globalThis.fetch = mock(async () => { calls++; return new Response(JSON.stringify({ ancestors: [], descendants: [] })); }) as typeof fetch;
    // Spend everything but the reserve (ordinary and detail are full).
    for (let i = 0; i < FEDIZEN_INSTANCE_BUDGET.perWindow - FEDIZEN_INSTANCE_BUDGET.priorityReserve; i++) fedizenInstanceBudget.spend();
    expect((await fedizenGet('token-a', '/api/v1/statuses/01P/context', { foreground: true })).status).toBe(200);
    expect((await fedizenGet('token-a', '/api/v1/statuses/01Q/context')).status).toBe(429);
    expect(calls).toBe(1);
  });
});
