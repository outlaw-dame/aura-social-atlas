/**
 * Atlas's share of Fedizen's request limit, for the whole server.
 *
 * Bonfire (v1.1.0-rc.1, and v1.1.0) limits its Mastodon API to 60 requests a minute per client address, in fixed
 * windows (bonfire_api_graphql masto_compatible_router: `plug :rate_limit, key_prefix: :api, scale_ms: 60_000,
 * limit: 60`; bonfire_ui_common RateLimit keys the count by `conn.remote_ip`; Hammer's default fixed window). Atlas
 * reaches Fedizen from one address for every reader, so that minute is shared by everyone, and limiting how many reads
 * one account has open (fedizen-read-budget.ts) only changes how fast it is spent. Bonfire's 429 carries Retry-After
 * and nothing about what is left, so Atlas keeps the count itself.
 *
 * The count is a sliding one: never more than `perWindow` requests in any 60 s. Whatever the phase of Fedizen's
 * windows or the difference between the two clocks, no window of Fedizen's can then hold more. What is left is
 * handed out by importance, so the first things a page needs are not crowded out by details:
 *  - priority (strict block/mute reads, and every write, which is never refused here): all of it;
 *  - ordinary (timelines, notifications, lists): all but a reserve kept for priority;
 *  - detail (single-post reads behind hydration and reply parents): a share, so they can't spend the minute.
 * A read that can't be sent soon is refused here, without reaching Fedizen (Google SRE book, ch. 21, client-side
 * throttling), and a 429 from Fedizen stops reads for everyone until its Retry-After passes, since it is one limit.
 *
 * This scheduling pool is per-process. In verified distributed mode, the separate service-only PostgreSQL
 * shared budget also claims a global slot before HTTP dispatch across every Atlas replica.
 * Never enable >1 shared-egress replica with this local pool alone (#325).
 */
export type BudgetClass = 'priority' | 'ordinary' | 'detail' | 'background';
/** A provisional read budget slot: keep it only after an outbound fetch is committed. */
export type ReadBudgetReservation = { commit(): void; cancel(): void };

const fromEnv = (): number | null => {
  const raw = typeof process !== 'undefined' ? process.env?.ATLAS_FEDIZEN_API_PER_MINUTE : undefined;
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) ? Math.min(600, Math.max(10, n)) : null;
};

export const FEDIZEN_INSTANCE_BUDGET = {
  /** Under Bonfire's 60: room for a request counted on Fedizen's side that Atlas didn't count (a timeout's retry by the pool, a redirect). */
  perWindow: fromEnv() ?? 54,
  windowMs: 60_000,
  /** Kept back from ordinary and detail reads. */
  priorityReserve: 6,
  /** The part of the window single-post reads may use. */
  detailShare: 0.6,
  /**
   * The part of the window work nobody is looking at may use: lookups that are kept and reused, such as which groups
   * someone has joined (a walk of the whole group directory, 40 at a time). On staging, 30 Nov 2026, those walks took
   * 43 of a minute's requests and left none for the posts on screen; this keeps them to a small share.
   */
  backgroundShare: 0.2,
  /** How long a read waits for room before it is refused here. */
  waitMs: { priority: 6_000, ordinary: 1_500, detail: 500, background: 3_000 },
} as const;

export class FedizenInstanceBudget {
  /** When each counted request was sent, oldest first; never longer than perWindow plus the writes of one window. */
  private sent: number[] = [];
  private blockedUntil = 0;

  constructor(private readonly limits: {
    perWindow: number; windowMs: number; priorityReserve: number; detailShare: number; backgroundShare?: number;
    waitMs: Record<BudgetClass, number>;
  } = FEDIZEN_INSTANCE_BUDGET) {}

  private cap(cls: BudgetClass): number {
    const all = this.limits.perWindow;
    if (cls === 'priority') return all;
    const ordinary = Math.max(1, all - this.limits.priorityReserve);
    if (cls === 'ordinary') return ordinary;
    const share = cls === 'background' ? (this.limits.backgroundShare ?? 0.2) : this.limits.detailShare;
    return Math.max(1, Math.min(ordinary, Math.floor(all * share)));
  }
  private prune(now: number) {
    const from = now - this.limits.windowMs;
    let drop = 0;
    while (drop < this.sent.length && this.sent[drop]! <= from) drop++;
    if (drop) this.sent.splice(0, drop);
    // Writes are never refused, so a burst of them could grow this; the newest are what matter.
    if (this.sent.length > this.limits.perWindow * 4) this.sent.splice(0, this.sent.length - this.limits.perWindow * 4);
  }

  /** Takes one request's worth if this class may send now (0), else says how long until it might (ms). */
  take(cls: BudgetClass, now = Date.now()): number {
    if (now < this.blockedUntil) return this.blockedUntil - now;
    this.prune(now);
    const cap = this.cap(cls);
    if (this.sent.length < cap) { this.sent.push(now); return 0; }
    // Room for this class opens when enough of the oldest leave the window.
    return Math.max(1, this.sent[this.sent.length - cap]! + this.limits.windowMs - now);
  }

  /** How long until this class could send (0: now), without taking anything: for telling a caller when to try again. */
  roomIn(cls: BudgetClass, now = Date.now()): number {
    if (now < this.blockedUntil) return this.blockedUntil - now;
    this.prune(now);
    const cap = this.cap(cls);
    return this.sent.length < cap ? 0 : Math.max(1, this.sent[this.sent.length - cap]! + this.limits.windowMs - now);
  }

  /** A request that is sent whatever the count says (a write: the reader's own action). Reads make room for it. */
  spend(now = Date.now()): void {
    this.prune(now);
    this.sent.push(now);
  }

  /**
   * A pending read may lose its grant or encounter another owner's 429
   * AFTER gaining a minute slot. Give the caller a one-shot reservation it
   * can release without refunding an unrelated request at a different time.
   * No background timer or retained token/owner data is introduced.
   */
  async reserve(cls: BudgetClass): Promise<ReadBudgetReservation | null> {
    const until = Date.now() + this.limits.waitMs[cls];
    for (;;) {
      const at = Date.now();
      const wait = this.take(cls, at);
      if (wait === 0) {
        let pending = true;
        return {
          commit: () => { pending = false; },
          cancel: () => {
            if (!pending) return;
            pending = false;
            // All attempts are timestamp-sorted; equal-millisecond entries
            // are indistinguishable for minute accounting, so cancel exactly
            // one such entry. A pruned entry is already uncounted.
            const index = this.sent.lastIndexOf(at);
            if (index !== -1) this.sent.splice(index, 1);
          },
        };
      }
      if (Date.now() + wait > until) return null;
      await new Promise(r => setTimeout(r, wait + 5));
    }
  }

  /** Compatibility API for callers that commit a request on admission. */
  async admit(cls: BudgetClass): Promise<boolean> {
    const reservation = await this.reserve(cls);
    if (!reservation) return false;
    reservation.commit();
    return true;
  }

  /** Fedizen answered 429: its limit is one for every reader, so nothing is sent until its Retry-After passes. */
  noteLimited(ms: number, now = Date.now()): void {
    if (Number.isFinite(ms) && ms > 0) this.blockedUntil = Math.max(this.blockedUntil, now + Math.min(ms, 120_000));
  }

  /** A concurrent Fedizen 429 may arrive after a caller's admission wait resolved. */
  isCoolingDown(now = Date.now()): boolean { return now < this.blockedUntil; }

  /** Counts only; nothing about who asked for what. */
  snapshot(now = Date.now()) {
    this.prune(now);
    return { inWindow: this.sent.length, perWindow: this.limits.perWindow, blockedMs: Math.max(0, this.blockedUntil - now) };
  }
  reset(): void { this.sent = []; this.blockedUntil = 0; }
}

export const fedizenInstanceBudget = new FedizenInstanceBudget();

/**
 * The same count for Fedizen's GraphQL endpoint, which Bonfire v1.1.0 limits on its own: 60 requests a minute per
 * client address, counted apart from the Mastodon API's (bonfire_api_graphql Plugs.Limits, the `:graphql` entry of
 * `:bonfire, :rate_limit`; RATE_LIMIT_GRAPHQL_MAX on Fedizen's side). Signed-out reads count too: it is by address.
 * A query asking for many things at once (aliases) is still one request, which is why per-post reads are batched
 * through it (bonfire-status-batch.server.ts).
 */
export const fedizenGraphqlBudget = new FedizenInstanceBudget();
