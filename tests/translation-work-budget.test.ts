import { describe, expect, test } from 'bun:test';
import { mayDispatchTranslation, TranslationQueue, TranslationSessionCache } from '../src/lib/translation/work-budget';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
};

describe('automatic translation consent', () => {
  test('disabling ambient auto permission cancels queued requests but retains explicit Translate taps', async () => {
    const q = new TranslationQueue(1, 2);
    const first = deferred<string>();
    let autoEnabled = true;
    let sent = 0;
    const initial = q.enqueue(async () => first.promise, () => true);
    const queuedAuto = q.enqueue(async () => { sent++; return 'should-not-send'; },
      () => mayDispatchTranslation(true, autoEnabled, false));
    const queuedManual = q.enqueue(async () => { sent++; return 'manual'; },
      () => mayDispatchTranslation(true, autoEnabled, true));
    expect(q.queued).toBe(2);
    autoEnabled = false;
    first.resolve('first');
    expect(await initial).toBe('first');
    expect(await queuedAuto).toBeUndefined();
    expect(await queuedManual).toBe('manual');
    expect(sent).toBe(1);
  });
  test('all providers are denied when the core owner/consent fence is revoked', () => {
    expect(mayDispatchTranslation(false, true, false)).toBe(false);
    expect(mayDispatchTranslation(false, true, true)).toBe(false);
    expect(mayDispatchTranslation(true, false, false)).toBe(false);
    expect(mayDispatchTranslation(true, false, true)).toBe(true);
  });
});

describe('bounded translated-content and language-detection memory', () => {
  test('keeps at most the configured number of recent inputs, with LRU eviction', () => {
    const cache = new TranslationSessionCache<string>(2, 500, 1000);
    cache.set('user-a:post1', 'one', 100);
    cache.set('user-a:post2', 'two', 100);
    expect(cache.get('user-a:post1', 101)).toBe('one');
    cache.set('user-a:post3', 'three', 101);
    expect(cache.size).toBe(2);
    expect(cache.get('user-a:post2', 102)).toBeUndefined();
    expect(cache.get('user-a:post1', 102)).toBe('one');
    expect(cache.get('user-a:post3', 1101)).toBeUndefined();
    expect(cache.get('user-a:post1', 99)).toBeUndefined();
  });
  test('caps memory and refuses oversized article text, without cross-owner collision', () => {
    const cache = new TranslationSessionCache<string>(10, 100, 1000);
    cache.set('user-a:status1', 'original-a', 1);
    cache.set('user-b:status1', 'original-b', 1);
    expect(cache.get('user-a:status1', 2)).toBe('original-a');
    expect(cache.get('user-b:status1', 2)).toBe('original-b');
    cache.set('user-a:giant', 'a'.repeat(16_001), 2);
    expect(cache.has('user-a:giant', 3)).toBe(false);
    for (let i = 0; i < 20; i++) cache.set('user-a:' + i, 'some copy', 3);
    expect(cache.usedChars).toBeLessThanOrEqual(100);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.usedChars).toBe(0);
  });
});

describe('bounded translation provider dispatch under concurrency and consent change', () => {
  test('at most 2 concurrent requests, FIFO, queue backpressure, and no post-revocation send', async () => {
    const gate = new TranslationQueue(2, 2);
    const tasks = [deferred<string>(), deferred<string>(), deferred<string>()];
    let started = 0;
    let consent = true;
    const run = (i: number) => gate.enqueue(async () => { started++; return tasks[i]!.promise; }, () => consent);
    const a = run(0), b = run(1), c = run(2);
    expect(gate.running).toBe(2);
    expect(gate.queued).toBe(1);
    const d = gate.enqueue(async () => 'fourth', () => consent);
    expect(gate.queued).toBe(2);
    const rejected = await gate.enqueue(async () => 'should-never-send', () => consent);
    expect(rejected).toBeUndefined();
    await Promise.resolve();
    expect(started).toBe(2);
    consent = false;
    tasks[0]!.resolve('one');
    tasks[1]!.resolve('two');
    expect(await a).toBe('one');
    expect(await b).toBe('two');
    expect(await c).toBeUndefined();
    expect(await d).toBeUndefined();
    expect(started).toBe(2);
    expect(gate.running).toBe(0);
    expect(gate.queued).toBe(0);
  });
  test('a rejected operation does not poison later requests or trigger retry loops', async () => {
    const gate = new TranslationQueue(1, 0);
    expect(await gate.enqueue(async () => 'no', () => false)).toBeUndefined();
    expect(await gate.enqueue(async () => { throw new Error('upstream failed'); }, () => true)).toBeUndefined();
    expect(await gate.enqueue(async () => 'yes', () => true)).toBe('yes');
    expect(gate.running).toBe(0);
  });
});
