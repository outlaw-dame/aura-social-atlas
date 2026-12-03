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
 * handed out by importance. Each class has a ceiling on the whole window (how full it may be when that class sends)
 * and the low classes also a cap on what they themselves may hold of it:
 *  - priority (strict block/mute reads, opening a conversation, and every write, which is never refused here): all of it;
 *  - ordinary (timelines, notifications, lists): all but a reserve kept for priority;
 *  - detail (single-post reads behind hydration and reply parents): up to the same ceiling as ordinary, but never
 *    more than detailShare of the window themselves, so they can't spend the minute;
 *  - background (work nobody is looking at): only while the window is less than backgroundCeiling full, and never
 *    more than backgroundShare of it themselves, so what people are waiting for always finds room.
 * Until 2 Dec 2026 a share was a ceiling on the whole window: once timelines and lists had used 60% of a minute, no
 * single-post read could go out at all, and posts lost their actions (staging logs: 42 sent, 114 refused in a minute).
 * A read that can't be sent soon is refused here, without reaching Fedizen (Google SRE book, ch. 21, client-side
 * throttling), and a 429 from Fedizen stops reads for everyone until its Retry-After passes, since it is one limit.
 *
 * This scheduling pool is per-process. In verified distributed mode, the separate service-only PostgreSQL
 * shared budget also claims a global slot before HTTP dispatch across every Atlas replica, by the same class rule
 * and constants (supabase/migrations/20261202060000_fedizen_shared_budget_classes.sql; parity is tested request by
 * request in scripts/test-fedizen-shared-budget-classes-postgres.mjs).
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
  /** Background work goes out only while the window is less than this part full (the rest is for people waiting). */
  backgroundCeiling: 2 / 3,
  /** How long a read waits for room before it is refused here. */
  waitMs: { priority: 6_000, ordinary: 1_500, detail: 500, background: 3_000 },
} as const;

export class FedizenInstanceBudget {
  /** Each counted request: when it was sent and its class, oldest first; never longer than perWindow plus the writes of one window. */
  private sent: { at: number; cls: BudgetClass }[] = [];
  private blockedUntil = 0;

  constructor(private readonly limits: {
    perWindow: number; windowMs: number; priorityReserve: number; detailShare: number; backgroundShare?: number;
    backgroundCeiling?: number; waitMs: Record<BudgetClass, number>;
  } = FEDIZEN_INSTANCE_BUDGET) {}

  /** How full the whole window may be when this class sends. */
  private ceiling(cls: BudgetClass): number {
    const all = this.limits.perWindow;
    if (cls === 'priority') return all;
    const ordinary = Math.max(1, all - this.limits.priorityReserve);
    if (cls === 'background') return Math.max(1, Math.min(ordinary, Math.floor(all * (this.limits.backgroundCeiling ?? 2 / 3))));
    return ordinary;
  }
  /** How much of the window this class may hold itself (Infinity: no cap of its own). */
  private own(cls: BudgetClass): number {
    const all = this.limits.perWindow;
    if (cls === 'detail') return Math.max(1, Math.floor(all * this.limits.detailShare));
    if (cls === 'background') return Math.max(1, Math.floor(all * (this.limits.backgroundShare ?? 0.2)));
    return Infinity;
  }
  private prune(now: number) {
    const from = now - this.limits.windowMs;
    let drop = 0;
    while (drop < this.sent.length && this.sent[drop]!.at <= from) drop++;
    if (drop) this.sent.splice(0, drop);
    // Writes are never refused, so a burst of them could grow this; the newest are what matter.
    if (this.sent.length > this.limits.perWindow * 4) this.sent.splice(0, this.sent.length - this.limits.perWindow * 4);
  }
  /** 0 when this class may send now, else how long until it might (ms). */
  private waitFor(cls: BudgetClass, now: number): number {
    const window = this.limits.windowMs;
    const ceiling = this.ceiling(cls), own = this.own(cls);
    let wait = 0;
    // The whole window: room opens when enough of the oldest requests leave it.
    if (this.sent.length >= ceiling) wait = Math.max(wait, this.sent[this.sent.length - ceiling]!.at + window - now);
    if (Number.isFinite(own)) {
      const mine = this.sent.filter(x => x.cls === cls);
      if (mine.length >= own) wait = Math.max(wait, mine[mine.length - own]!.at + window - now);
    }
    return wait > 0 ? Math.max(1, wait) : 0;
  }

  /** Takes one request's worth if this class may send now (0), else says how long until it might (ms). */
  take(cls: BudgetClass, now = Date.now()): number {
    if (now < this.blockedUntil) return this.blockedUntil - now;
    this.prune(now);
    const wait = this.waitFor(cls, now);
    if (wait === 0) this.sent.push({ at: now, cls });
    return wait;
  }

  /** How long until this class could send (0: now), without taking anything: for telling a caller when to try again. */
  roomIn(cls: BudgetClass, now = Date.now()): number {
    if (now < this.blockedUntil) return this.blockedUntil - now;
    this.prune(now);
    return this.waitFor(cls, now);
  }

  /** A request that is sent whatever the count says (a write: the reader's own action). Reads make room for it. */
  spend(now = Date.now()): void {
    this.prune(now);
    this.sent.push({ at: now, cls: 'priority' });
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
            let index = -1;
            for (let i = this.sent.length - 1; i >= 0; i--) if (this.sent[i]!.at === at && this.sent[i]!.cls === cls) { index = i; break; }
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
    const byClass: Record<BudgetClass, number> = { priority: 0, ordinary: 0, detail: 0, background: 0 };
    for (const x of this.sent) byClass[x.cls]++;
    return { inWindow: this.sent.length, byClass, perWindow: this.limits.perWindow, blockedMs: Math.max(0, this.blockedUntil - now) };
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
