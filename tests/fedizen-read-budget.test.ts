import { describe, expect, test } from 'bun:test';
import { FedizenReadBudget } from '../src/lib/fedizen-read-budget';

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
};
const limits = { ordinary: 2, reservedModeration: 1, perAccountOrdinary: 1,
  perAccountModeration: 2, maxWaiting: 3, ordinaryWaitMs: 250, moderationWaitMs: 250 };

describe('Fedizen REST admission control (no real upstream requests)', () => {
  test('reserves moderation capacity while ordinary reads saturate the budget', async () => {
    const gate = new FedizenReadBudget(limits);
    const a = deferred<string>(), b = deferred<string>(), m = deferred<string>();
    let calls = 0;
    const x = gate.schedule('account-1', 'ordinary', async () => { calls++; return a.promise; }, () => 'unavailable', () => true);
    const y = gate.schedule('account-2', 'ordinary', async () => { calls++; return b.promise; }, () => 'unavailable', () => true);
    const z = gate.schedule('account-1', 'moderation', async () => { calls++; return m.promise; }, () => 'unavailable', () => true);
    expect(gate.snapshot).toEqual({ ordinary: 2, moderation: 1, waiting: 0, accounts: 2 });
    await Promise.resolve();
    expect(calls).toBe(3);
    m.resolve('complete-blocks');
    a.resolve('feed');
    b.resolve('notifications');
    expect(await Promise.all([x, y, z])).toEqual(['feed', 'notifications', 'complete-blocks']);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(gate.snapshot).toEqual({ ordinary: 0, moderation: 0, waiting: 0, accounts: 0 });
  });

  test('does not let one busy owner starve other accounts; queue size is bounded', async () => {
    const gate = new FedizenReadBudget(limits);
    const first = deferred<string>();
    const a = gate.schedule('a', 'ordinary', () => first.promise, () => 'refused', () => true);
    const b = gate.schedule('a', 'ordinary', async () => 'second', () => 'refused', () => true);
    const c = gate.schedule('b', 'ordinary', async () => 'different-owner', () => 'refused', () => true);
    expect(gate.snapshot.ordinary).toBe(2);
    expect(gate.snapshot.waiting).toBe(1);
    expect(await c).toBe('different-owner');
    first.resolve('first');
    expect(await a).toBe('first');
    expect(await b).toBe('second');
  });

  test('strict moderation may take its reserved slot even when ordinary waiting queue is full', async () => {
    const gate = new FedizenReadBudget({ ...limits, ordinary: 1, maxWaiting: 1 });
    const ordinary = deferred<string>();
    const moderation = deferred<string>();
    const first = gate.schedule('a', 'ordinary', () => ordinary.promise, () => 'refused', () => true);
    const waiting = gate.schedule('b', 'ordinary', async () => 'queued-read', () => 'refused', () => true);
    // Existing queue is already at its cap. A moderation request must
    // still use its reserved capacity rather than fail closed unnecessarily.
    const mod = gate.schedule('c', 'moderation', () => moderation.promise, () => 'refused', () => true);
    expect(gate.snapshot).toEqual({ ordinary: 1, moderation: 1, waiting: 1, accounts: 2 });
    moderation.resolve('complete-moderation');
    expect(await mod).toBe('complete-moderation');
    ordinary.resolve('read');
    expect(await first).toBe('read');
    expect(await waiting).toBe('queued-read');
  });

  test('a second owner can use a free ordinary slot despite a full queue from a saturated owner', async () => {
    const gate = new FedizenReadBudget({ ...limits, ordinary: 2, maxWaiting: 1 });
    const slow = deferred<string>();
    const first = gate.schedule('same', 'ordinary', () => slow.promise, () => 'refused', () => true);
    const waiting = gate.schedule('same', 'ordinary', async () => 'next', () => 'refused', () => true);
    expect(gate.snapshot.waiting).toBe(1);
    // Ordinary capacity remains available; the queued owner has already
    // consumed its per-account allowance, so a different owner is admitted.
    expect(await gate.schedule('different', 'ordinary', async () => 'other owner',
      () => 'refused', () => true)).toBe('other owner');
    slow.resolve('first');
    expect(await first).toBe('first');
    expect(await waiting).toBe('next');
  });

  test('an upstream 429 observed while queued prevents any subsequent send', async () => {
    const gate = new FedizenReadBudget({ ...limits, ordinary: 1 });
    const hold = deferred<string>();
    const a = gate.schedule('a', 'ordinary', () => hold.promise, () => 'refused', () => true);
    let permitted = true, sent = 0;
    const b = gate.schedule('a', 'ordinary', async () => { sent++; return 'unsafe'; },
      () => 'rate-limited', () => permitted);
    permitted = false; // another route returned 429 and established Retry-After
    hold.resolve('done');
    expect(await a).toBe('done');
    expect(await b).toBe('rate-limited');
    expect(sent).toBe(0);
  });

  test('queue saturation and timeout refuse promptly, never wait indefinitely or send beyond budget', async () => {
    const gate = new FedizenReadBudget({ ...limits, ordinary: 1, maxWaiting: 1,
      ordinaryWaitMs: 10 });
    const hold = deferred<string>();
    const active = gate.schedule('a', 'ordinary', () => hold.promise, () => 'refused', () => true);
    let sent = 0;
    const waiting = gate.schedule('a', 'ordinary', async () => { sent++; return 'unsafe'; },
      () => 'overloaded', () => true);
    const excessive = gate.schedule('a', 'ordinary', async () => { sent++; return 'unsafe2'; },
      () => 'overloaded', () => true);
    expect(await excessive).toBe('overloaded');
    expect(await waiting).toBe('overloaded');
    expect(sent).toBe(0);
    hold.resolve('done');
    expect(await active).toBe('done');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(gate.snapshot.waiting).toBe(0);
  });

  test('100 simultaneous owner-scoped reads never exceed total concurrency or queue limits', async () => {
    const gate = new FedizenReadBudget({ ...limits, ordinary: 12,
      perAccountOrdinary: 4, maxWaiting: 64, ordinaryWaitMs: 2500 });
    let active = 0, peak = 0, called = 0;
    const promise = Array.from({ length: 100 }, (_, i) => gate.schedule(
      'owner-' + (i % 30), 'ordinary',
      async () => {
        active++;
        called++;
        peak = Math.max(peak, active);
        await Promise.resolve();
        await new Promise(resolve => setTimeout(resolve, 0));
        active--;
        return 'served';
      },
      () => 'overloaded',
      () => true,
    ));
    const results = await Promise.all(promise);
    expect(peak).toBeLessThanOrEqual(12);
    expect(called).toBeLessThanOrEqual(76); // 12 admitted + 64 queued
    expect(results.filter(x => x === 'overloaded').length).toBeGreaterThanOrEqual(24);
    expect(gate.snapshot).toEqual({ ordinary: 0, moderation: 0, waiting: 0, accounts: 0 });
  });

  test('ordinary FIFO is not starved by newer moderation when its reserved slot is busy', async () => {
    const gate = new FedizenReadBudget({ ...limits, ordinary: 1, reservedModeration: 1 });
    const firstHold = deferred<string>();
    const moderationHold = deferred<string>();
    const nextOrdinaryHold = deferred<string>();
    const nextModerationHold = deferred<string>();
    const order: string[] = [];
    const first = gate.schedule('owner-a', 'ordinary', () => firstHold.promise,
      () => 'unavailable', () => true);
    const reserved = gate.schedule('owner-m', 'moderation', () => moderationHold.promise,
      () => 'unavailable', () => true);
    const queuedOrdinary = gate.schedule('owner-b', 'ordinary', () => {
      order.push('ordinary'); return nextOrdinaryHold.promise;
    }, () => 'unavailable', () => true);
    const queuedModeration = gate.schedule('owner-n', 'moderation', () => {
      order.push('moderation'); return nextModerationHold.promise;
    }, () => 'unavailable', () => true);
    firstHold.resolve('first');
    expect(await first).toBe('first');
    await Promise.resolve();
    expect(order).toEqual(['ordinary']);
    nextOrdinaryHold.resolve('ordinary');
    expect(await queuedOrdinary).toBe('ordinary');
    moderationHold.resolve('reserved');
    expect(await reserved).toBe('reserved');
    await Promise.resolve();
    expect(order).toEqual(['ordinary', 'moderation']);
    nextModerationHold.resolve('moderation');
    expect(await queuedModeration).toBe('moderation');
    expect(gate.snapshot.waiting).toBe(0);
  });

  test('one owner cannot monopolize the waiting queue across accounts', async () => {
    const gate = new FedizenReadBudget({ ...limits, ordinary: 1, reservedModeration: 0,
      maxWaiting: 8, perAccountWaiting: 2 });
    const hold = deferred<string>();
    const first = gate.schedule('noisy', 'ordinary', () => hold.promise,
      () => 'unavailable', () => true);
    const queuedA = gate.schedule('noisy', 'ordinary', async () => 'a',
      () => 'unavailable', () => true);
    const queuedB = gate.schedule('noisy', 'ordinary', async () => 'b',
      () => 'unavailable', () => true);
    let leaked = 0;
    const refused = gate.schedule('noisy', 'ordinary', async () => { leaked++; return 'unsafe'; },
      () => 'overloaded', () => true);
    expect(await refused).toBe('overloaded');
    const anotherOwner = gate.schedule('other-owner', 'ordinary', async () => 'safe',
      () => 'overloaded', () => true);
    expect(gate.snapshot.waiting).toBe(3);
    hold.resolve('first');
    expect(await first).toBe('first');
    expect(await Promise.all([queuedA, queuedB, anotherOwner])).toEqual(['a', 'b', 'safe']);
    expect(leaked).toBe(0);
    expect(gate.snapshot.waiting).toBe(0);
  });

  test('keeps moderation waiting capacity when ordinary work fills its quota', async () => {
    const gate = new FedizenReadBudget({ ...limits, ordinary: 1, reservedModeration: 1,
      maxWaiting: 4, perAccountWaiting: 4 });
    const ordinaryHold = deferred<string>();
    const moderationHold = deferred<string>();
    const first = gate.schedule('ordinary-active', 'ordinary', () => ordinaryHold.promise,
      () => 'unavailable', () => true);
    const modActive = gate.schedule('moderation-active', 'moderation', () => moderationHold.promise,
      () => 'unavailable', () => true);
    const waiting = ['one', 'two', 'three'].map(owner =>
      gate.schedule(owner, 'ordinary', async () => owner, () => 'unavailable', () => true));
    const refused = gate.schedule('four', 'ordinary', async () => 'unsafe',
      () => 'overloaded', () => true);
    expect(await refused).toBe('overloaded');
    const strict = gate.schedule('strict', 'moderation', async () => 'complete',
      () => 'unavailable', () => true);
    expect(gate.snapshot.waiting).toBe(4);
    moderationHold.resolve('moderation active');
    ordinaryHold.resolve('ordinary active');
    expect(await Promise.all([first, modActive])).toEqual(['ordinary active', 'moderation active']);
    expect(await strict).toBe('complete');
    expect(await Promise.all(waiting)).toEqual(['one', 'two', 'three']);
    expect(gate.snapshot.waiting).toBe(0);
  });

  test('exceptions free slots and do not poison subsequent admissions', async () => {
    const gate = new FedizenReadBudget(limits);
    expect(await gate.schedule('a', 'ordinary', async () => { throw new Error('network down'); },
      () => 'unavailable', () => true)).toBe('unavailable');
    expect(await gate.schedule('a', 'ordinary', async () => 'recovered',
      () => 'unavailable', () => true)).toBe('recovered');
  });
});
