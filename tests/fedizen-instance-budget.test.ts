import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { FEDIZEN_INSTANCE_BUDGET, FedizenInstanceBudget, fedizenInstanceBudget } from '../src/lib/fedizen-instance-budget';
import { accountKey, resetRateLimitState } from '../src/lib/fedizen-rate-limit';
import { fedizenGet, fedizenSend } from '../src/lib/fedizen.server';
import { fedizenReadMetrics } from '../src/lib/fedizen-read-telemetry';
import { _resetBreaker, noteFedizenTimeout } from '../src/lib/fedizen-breaker';

const limits = { perWindow: 54, windowMs: 60_000, priorityReserve: 6, detailShare: 0.6, waitMs: { priority: 40, ordinary: 20, detail: 10, background: 10 } };
const T0 = Date.parse('2026-11-30T12:00:30Z'); // mid-minute on purpose: the count doesn't depend on window phase

describe("Atlas's share of Fedizen's 60 requests a minute", () => {
  test('the default stays under Bonfire\'s 60, with a reserve and a share for details', () => {
    expect(FEDIZEN_INSTANCE_BUDGET.perWindow).toBeLessThan(60);
    expect(FEDIZEN_INSTANCE_BUDGET.windowMs).toBe(60_000);
  });

  test('never more than the budget in any 60 s, wherever Fedizen\'s minute starts', () => {
    const b = new FedizenInstanceBudget(limits);
    const sent: number[] = [];
    // Ask 4 times a second for 5 minutes, every class in turn.
    for (let t = T0; t < T0 + 300_000; t += 250) {
      for (const cls of ['priority', 'ordinary', 'detail'] as const) if (b.take(cls, t) === 0) sent.push(t);
    }
    // Slide a 60 s window over every send: none holds more than the budget (so no fixed window of Fedizen's can).
    for (let i = 0; i < sent.length; i++) {
      const inWindow = sent.filter(x => x >= sent[i]! && x < sent[i]! + 60_000).length;
      expect(inWindow).toBeLessThanOrEqual(54);
    }
    // And the budget is used, not wasted: about 54 a minute over the 5 minutes.
    expect(sent.length).toBeGreaterThanOrEqual(54 * 5);
  });

  test('details stop first, ordinary reads next, and the reserve is left for block/mute reads and writes', () => {
    const b = new FedizenInstanceBudget(limits);
    let detail = 0, ordinary = 0, priority = 0;
    while (b.take('detail', T0) === 0) detail++;
    while (b.take('ordinary', T0) === 0) ordinary++;
    while (b.take('priority', T0) === 0) priority++;
    expect(detail).toBe(32);            // 60% of 54
    expect(detail + ordinary).toBe(48); // all but the reserve
    expect(detail + ordinary + priority).toBe(54);
    // Background work (membership walks) gets the smallest share.
    const bg = new FedizenInstanceBudget({ ...limits, backgroundShare: 0.2 });
    let background = 0;
    while (bg.take('background', T0) === 0) background++;
    expect(background).toBe(10);
    expect(bg.take('ordinary', T0)).toBe(0);
    // The wait named is when room opens: a minute after the oldest request.
    expect(b.take('priority', T0 + 1_000)).toBe(59_000);
    expect(b.take('priority', T0 + 60_000)).toBe(0);
  });

  test('timelines and lists using most of the minute no longer starve single-post reads (2 Dec 2026)', () => {
    // Staging: 42 sent and 114 single-post reads refused in a minute, because a share was a ceiling on the whole
    // window: past 32 requests of any kind, no post could be read and cards lost their actions.
    const b = new FedizenInstanceBudget(limits);
    for (let i = 0; i < 40; i++) expect(b.take('ordinary', T0)).toBe(0);
    let detail = 0;
    while (b.take('detail', T0) === 0) detail++;
    expect(detail).toBe(8); // up to ordinary's ceiling (48), not refused at 32
    expect(b.snapshot(T0).byClass).toEqual({ priority: 0, ordinary: 40, detail: 8, background: 0 });
    // Details still can't spend the minute on their own: at most 60% of it.
    const d = new FedizenInstanceBudget(limits);
    let only = 0;
    while (d.take('detail', T0) === 0) only++;
    expect(only).toBe(32);
    expect(d.take('detail', T0 + 1_000)).toBe(59_000); // when the oldest detail leaves the window
    expect(d.take('ordinary', T0)).toBe(0); // and ordinary reads still have room
  });

  test('background work goes out only while two thirds of the minute are free of it, and holds a fifth at most', () => {
    const b = new FedizenInstanceBudget({ ...limits, backgroundShare: 0.2, backgroundCeiling: 2 / 3 });
    let background = 0;
    while (b.take('background', T0) === 0) background++;
    expect(background).toBe(10);
    // With people's reads filling the window past 36, background waits even though its own share has room.
    const c = new FedizenInstanceBudget({ ...limits, backgroundShare: 0.2, backgroundCeiling: 2 / 3 });
    for (let i = 0; i < 36; i++) c.take('ordinary', T0);
    expect(c.take('background', T0)).toBeGreaterThan(0);
    expect(c.roomIn('background', T0)).toBe(60_000);
    expect(c.take('ordinary', T0)).toBe(0);
  });

  test('a write is always counted and never refused; reads make room for it', () => {
    const b = new FedizenInstanceBudget(limits);
    for (let i = 0; i < 54; i++) b.spend(T0);
    b.spend(T0); // over the budget: still sent
    expect(b.snapshot(T0).inWindow).toBe(55);
    expect(b.take('ordinary', T0 + 1)).toBeGreaterThan(0);
  });

  test('canceling provisional slots is idempotent and never refunds a committed fetch', async () => {
    const b = new FedizenInstanceBudget({ ...limits, perWindow: 2, priorityReserve: 0, detailShare: 1 });
    const first = await b.reserve('ordinary');
    const second = await b.reserve('ordinary');
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(b.snapshot().inWindow).toBe(2);
    first!.cancel();
    first!.cancel();
    expect(b.snapshot().inWindow).toBe(1);
    second!.commit();
    second!.cancel();
    expect(b.snapshot().inWindow).toBe(1);
    const third = await b.reserve('ordinary');
    expect(third).not.toBeNull();
    expect(b.snapshot().inWindow).toBe(2);
    third!.cancel();
    expect(b.snapshot().inWindow).toBe(1);
  });

  test('refunding a provisional request does not lift a Fedizen 429 hold', async () => {
    const b = new FedizenInstanceBudget(limits);
    const reservation = await b.reserve('priority');
    expect(reservation).not.toBeNull();
    b.noteLimited(30_000);
    reservation!.cancel();
    expect(b.snapshot().inWindow).toBe(0);
    expect(b.snapshot().blockedMs).toBeGreaterThan(0);
    expect(await b.admit('detail')).toBe(false);
  });

  test('a 429 from Fedizen stops every class until its Retry-After passes', () => {
    const b = new FedizenInstanceBudget(limits);
    b.noteLimited(20_000, T0);
    expect(b.take('priority', T0 + 1_000)).toBe(19_000);
    expect(b.take('ordinary', T0 + 19_999)).toBe(1);
    expect(b.take('ordinary', T0 + 20_000)).toBe(0);
  });

  test('admit waits a short while for room, then refuses', async () => {
    const b = new FedizenInstanceBudget({ ...limits, perWindow: 2, priorityReserve: 0, detailShare: 1, windowMs: 30, waitMs: { priority: 200, ordinary: 200, detail: 200, background: 200 } });
    expect(await b.admit('ordinary')).toBe(true);
    expect(await b.admit('ordinary')).toBe(true);
    const started = Date.now();
    expect(await b.admit('ordinary')).toBe(true); // room opens 30 ms on, within the wait
    expect(Date.now() - started).toBeGreaterThanOrEqual(5);
    const slow = new FedizenInstanceBudget({ ...limits, perWindow: 1, priorityReserve: 0, detailShare: 1 });
    expect(await slow.admit('detail')).toBe(true);
    const t = Date.now();
    expect(await slow.admit('detail')).toBe(false); // a minute away: refused at once
    expect(Date.now() - t).toBeLessThan(50);
  });
});

describe('reads and writes go through it', () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => resetRateLimitState());
  afterEach(() => { globalThis.fetch = realFetch; resetRateLimitState(); });

  test('with the minute spent, a read is refused here without reaching Fedizen, and counted as a local refusal', async () => {
    let calls = 0;
    globalThis.fetch = mock(async () => { calls += 1; return new Response('[]'); }) as typeof fetch;
    for (let i = 0; i < FEDIZEN_INSTANCE_BUDGET.perWindow; i++) fedizenInstanceBudget.spend();
    fedizenReadMetrics.flush();
    const r = await fedizenGet('token-a', '/api/v1/timelines/home?limit=20');
    expect(r).toMatchObject({ status: 429, failure: 'refused' });
    expect(calls).toBe(0);
    expect(fedizenReadMetrics.flush()?.localRefusals.budget).toBe(1);
  });

  test('that refusal starts no cooldown: the next minute reads again', async () => {
    globalThis.fetch = mock(async () => new Response('[]')) as typeof fetch;
    for (let i = 0; i < FEDIZEN_INSTANCE_BUDGET.perWindow; i++) fedizenInstanceBudget.spend();
    expect((await fedizenGet('token-a', '/api/v1/timelines/home?limit=20')).status).toBe(429);
    fedizenInstanceBudget.reset(); // the minute passed
    expect((await fedizenGet('token-a', '/api/v1/timelines/home?limit=20')).status).toBe(200);
  });

  test('reads and writes are each counted once; a joined or reused read is not', async () => {
    globalThis.fetch = mock(async () => new Response('[]')) as typeof fetch;
    await Promise.all([fedizenGet('token-a', '/api/v1/timelines/home?limit=20'), fedizenGet('token-a', '/api/v1/timelines/home?limit=20')]);
    await fedizenGet('token-a', '/api/v1/timelines/home?limit=20'); // micro-cache
    expect(fedizenInstanceBudget.snapshot().inWindow).toBe(1);
    globalThis.fetch = mock(async () => new Response('{}')) as typeof fetch;
    await fedizenSend('token-a', 'POST', '/api/v1/statuses/01POST/favourite');
    expect(fedizenInstanceBudget.snapshot().inWindow).toBe(2);
  });

  test('while reads are paused because Fedizen stopped answering, refused reads spend nothing', async () => {
    let calls = 0;
    globalThis.fetch = mock(async () => { calls += 1; return new Response('[]'); }) as typeof fetch;
    _resetBreaker();
    // Three time-outs on two kinds of read start the pause.
    noteFedizenTimeout('/api/v1/timelines/home'); noteFedizenTimeout('/api/v1/notifications'); noteFedizenTimeout('/api/v1/timelines/home');
    for (let i = 0; i < 60; i++) expect((await fedizenGet('token-a', `/api/v1/timelines/home?limit=20&max_id=${i}`)).failure).toBe('unreachable');
    expect(calls).toBe(0);
    expect(fedizenInstanceBudget.snapshot().inWindow).toBe(0);
    _resetBreaker();
    expect((await fedizenGet('token-a', '/api/v1/timelines/home?limit=20')).status).toBe(200);
  });

  test("Fedizen's own 429 holds every account's reads, since the limit is one for Atlas", async () => {
    let calls = 0;
    globalThis.fetch = mock(async () => { calls += 1; return new Response('', { status: 429, headers: { 'retry-after': '20' } }); }) as typeof fetch;
    expect((await fedizenGet('token-a', '/api/v1/timelines/home?limit=20')).status).toBe(429);
    expect((await fedizenGet('token-b', '/api/v1/notifications?limit=20')).status).toBe(429);
    expect(calls).toBe(1);
    expect(await accountKey('token-b')).not.toBe(await accountKey('token-a'));
  });
});
