/**
 * Bounded session-only translation work.
 *
 * A long feed or thread can mount hundreds of translatable objects. Neither
 * the browser's detected-language cache nor the translated-content cache may
 * retain unlimited user text. Queue limits apply to work waiting to leave the
 * device; calling an overloaded queue never dispatches another cloud request.
 */
export class TranslationSessionCache<T> {
  private data = new Map<string, { value: T; at: number; chars: number }>();
  private chars = 0;
  constructor(
    private readonly maxEntries = 128,
    private readonly maxChars = 250_000,
    private readonly ttlMs = 30 * 60_000,
  ) {}
  get(key: string, now = Date.now()): T | undefined {
    const item = this.data.get(key);
    if (!item) return undefined;
    if (now < item.at || now - item.at >= this.ttlMs) { this.remove(key); return undefined; }
    // LRU: a frequently re-rendered visible card stays, distant cards expire.
    this.data.delete(key);
    this.data.set(key, item);
    return item.value;
  }
  has(key: string, now = Date.now()): boolean {
    const hit = this.data.get(key);
    if (!hit) return false;
    if (now < hit.at || now - hit.at >= this.ttlMs) { this.remove(key); return false; }
    return true;
  }
  set(key: string, value: T, now = Date.now()): void {
    // Count UTF-16 code units; large source articles are not cached at all.
    const chars = key.length + JSON.stringify(value).length;
    if (chars > 16_000 || chars > this.maxChars || !Number.isFinite(now)) return;
    this.remove(key);
    this.data.set(key, { value, at: now, chars });
    this.chars += chars;
    while (this.data.size > this.maxEntries || this.chars > this.maxChars) {
      this.remove(this.data.keys().next().value!);
    }
  }
  private remove(key: string) {
    const old = this.data.get(key);
    if (!old) return;
    this.chars -= old.chars;
    this.data.delete(key);
  }
  get size() { return this.data.size; }
  get usedChars() { return this.chars; }
  clear() { this.data.clear(); this.chars = 0; }
}

/**
 * A user-requested translation is not the same as ambient auto-translation.
 * Disabling automatic translation immediately fences queued automatic work,
 * without silently revoking an explicit Translate tap.
 */
export function mayDispatchTranslation(authorized: boolean, automatic: boolean, requested: boolean): boolean {
  return authorized && (requested || automatic);
}

/**
 * FIFO dispatch with a bounded queued count; no unbounded promise chains or
 * parallel requests from a conversation-wide Translate action. Re-check
 * permission immediately before dispatch, not only when a job is enqueued.
 */
export class TranslationQueue {
  private active = 0;
  private waiting: Array<{
    run: () => Promise<unknown>;
    allowed: () => boolean;
    resolve: (value: unknown) => void;
  }> = [];
  constructor(private readonly parallel: number, private readonly maxWaiting: number) {
    if (!Number.isInteger(parallel) || parallel < 1 || !Number.isInteger(maxWaiting) || maxWaiting < 0) throw new Error('Invalid translation queue limits');
  }
  enqueue<T>(run: () => Promise<T>, allowed: () => boolean): Promise<T | undefined> {
    if (!allowed() || (this.active >= this.parallel && this.waiting.length >= this.maxWaiting)) return Promise.resolve(undefined);
    return new Promise<T | undefined>(resolve => {
      this.waiting.push({ run, allowed, resolve: resolve as (value: unknown) => void });
      this.drain();
    });
  }
  private drain() {
    while (this.active < this.parallel && this.waiting.length) {
      const task = this.waiting.shift()!;
      if (!task.allowed()) { task.resolve(undefined); continue; }
      this.active++;
      const finish = (value: unknown) => {
        // Release BEFORE waking the caller: a new request in the same
        // microtask must not see a phantom occupied slot and fail.
        this.active--;
        this.drain();
        task.resolve(value);
      };
      void Promise.resolve().then(() => task.allowed() ? task.run() : undefined)
        .then(finish, () => finish(undefined));
    }
  }
  get running() { return this.active; }
  get queued() { return this.waiting.length; }
}
