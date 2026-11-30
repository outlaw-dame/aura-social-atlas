/**
 * Only concurrent identical remote public-origin reads may share work.
 * Never retain a completed reply body: another server can delete the post,
 * change its audience or revoke access without any Atlas/Bonfire event.
 *
 * This pool contains ONLY raw origin GETs, never a viewer's moderation or
 * connection state. The caller independently checks the current owner.
 */
export class OriginInflight<T> {
  private readonly inflight = new Map<string, Promise<T>>();
  constructor(private readonly maxActive = 24) {
    if (!Number.isSafeInteger(maxActive) || maxActive < 1 || maxActive > 64)
      throw new Error('Origin inflight capacity must be bounded.');
  }

  async run(key: string, load: () => Promise<T>): Promise<T | undefined> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    if (this.inflight.size >= this.maxActive) return undefined;
    // Defer load until the map owns this promise, including when a test
    // loader rejects synchronously. A failed response is never retained.
    const task = Promise.resolve().then(load);
    const settled = task.finally(() => {
      if (this.inflight.get(key) === settled) this.inflight.delete(key);
    });
    this.inflight.set(key, settled);
    return settled;
  }

  /** Read-only operational signal: no account keys or request URLs. */
  activeCount(): number { return this.inflight.size; }
}
