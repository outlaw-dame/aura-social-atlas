import { beforeEach, afterEach, describe, expect, mock, test } from 'bun:test';
import {
  accountKey, accountReadEpoch, isCurrentReadEpoch,
  forgetAccountReads, resetRateLimitState,
} from '../src/lib/fedizen-rate-limit';
import { fedizenGet, fedizenSend } from '../src/lib/fedizen.server';
import { fedizenReadBudget } from '../src/lib/fedizen-read-budget';
import { fedizenReadMetrics } from '../src/lib/fedizen-read-telemetry';

const originalFetch = globalThis.fetch;
beforeEach(resetRateLimitState);
afterEach(() => { globalThis.fetch = originalFetch; });

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
};
const post = (favourited: boolean) => ({
  id: '01STALE', content: '<p>original</p>',
  created_at: '2026-11-22T10:00:00Z',
  account: { id: '01AUTHOR', acct: 'artist', display_name: 'Artist' },
  favourited,
});

describe('owner-write fencing of in-flight authenticated GETs', () => {
  test('a pre-like status read cannot overwrite the changed-state cache or reach its waiting caller', async () => {
    const started = deferred(), release = deferred();
    let reads = 0;
    globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response('{}', { status: 200 });
      reads++;
      if (reads === 1) {
        started.resolve();
        await release.promise;
        return new Response(JSON.stringify(post(false)), { status: 200 });
      }
      return new Response(JSON.stringify(post(true)), { status: 200 });
    }) as typeof fetch;
    const stale = fedizenGet('token-a', '/api/v1/statuses/01STALE');
    await started.promise;
    expect((await fedizenSend('token-a', 'POST', '/api/v1/statuses/01STALE/favourite')).status).toBe(200);
    release.resolve();
    const first = await stale;
    expect(first.status).toBe(503);
    expect(first.data).toEqual([]);
    const fresh = await fedizenGet('token-a', '/api/v1/statuses/01STALE');
    expect(fresh.status).toBe(200);
    expect((fresh.data[0] as { favourited?: boolean }).favourited).toBe(true);
    expect(reads).toBe(2);
    // No retained status body: a later read must make another provider call,
    // while an in-flight pre-write response remains fenced.
    expect((await fedizenGet('token-a', '/api/v1/statuses/01STALE')).status).toBe(200);
    expect(reads).toBe(3);
  });

  test('a queued pre-write read never dispatches after its account generation changes', async () => {
    const release = deferred();
    let started = 0;
    globalThis.fetch = mock(async () => {
      started++;
      await release.promise;
      return new Response(JSON.stringify(post(false)), { status: 200 });
    }) as typeof fetch;
    const pending = Array.from({ length: 5 }, (_, i) =>
      fedizenGet('token-queued-write', `/api/v1/statuses/01PREWRITE${i}`));
    // Four same-owner reads are in flight; the fifth must be admitted only
    // after one slot releases (the queue has a separate 1.5s deadline).
    for (let i = 0; i < 100 && fedizenReadBudget.snapshot.waiting === 0; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    expect(fedizenReadBudget.snapshot.waiting).toBe(1);
    expect(started).toBe(4);
    forgetAccountReads(await accountKey('token-queued-write'));
    release.resolve();
    const answers = await Promise.all(pending);
    expect(answers.map(a => a.status)).toEqual([503, 503, 503, 503, 503]);
    expect(started).toBe(4); // pre-write queued fifth GET was never sent
    expect(fedizenReadBudget.snapshot.waiting).toBe(0);
  });

  test('ten callers coalescing one queued overload each count as locally refused', async () => {
    // Deliberately hold the owner's four ordinary slots while the fifth
    // unique path is queued. No request is sent to Fedizen for the fifth.
    fedizenReadMetrics.flush();
    const release = deferred();
    let started = 0;
    globalThis.fetch = mock(async () => {
      started++;
      await release.promise;
      return new Response(JSON.stringify(post(false)), { status: 200 });
    }) as typeof fetch;
    const owner = 'token-coalesced-overload';
    const active = Array.from({ length: 4 }, (_, n) =>
      fedizenGet(owner, `/api/v1/statuses/01ACTIVE${n}`));
    for (let i = 0; i < 100 && started < 4; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    expect(started).toBe(4);
    const waiting = Array.from({ length: 10 }, () =>
      fedizenGet(owner, '/api/v1/statuses/01OVERLOAD'));
    expect((await Promise.all(waiting)).map(r => r.status)).toEqual(Array(10).fill(503));
    expect(started).toBe(4);
    const report = fedizenReadMetrics.flush();
    expect(report?.localRefusals.capacity).toBe(10);
    release.resolve();
    expect((await Promise.all(active)).map(r => r.status)).toEqual(Array(4).fill(200));
    fedizenReadMetrics.flush();
  });

  test('invalidating a different Fedizen account does not poison another owner read', async () => {
    const started = deferred(), release = deferred();
    globalThis.fetch = mock(async () => {
      started.resolve();
      await release.promise;
      return new Response(JSON.stringify(post(false)), { status: 200 });
    }) as typeof fetch;
    const outstanding = fedizenGet('token-a', '/api/v1/statuses/01STALE');
    await started.promise;
    forgetAccountReads(await accountKey('token-b'));
    release.resolve();
    expect((await outstanding).status).toBe(200);
  });

  test('an evicted epoch cannot become valid again when its owner returns', () => {
    const old = accountReadEpoch('old-account');
    for (let i = 0; i < 5_100; i++) accountReadEpoch('account-' + i);
    expect(isCurrentReadEpoch('old-account', old)).toBe(false);
    const current = accountReadEpoch('old-account');
    expect(current).not.toBe(old);
    expect(isCurrentReadEpoch('old-account', current)).toBe(true);
    forgetAccountReads('old-account');
    expect(isCurrentReadEpoch('old-account', current)).toBe(false);
  });
});
