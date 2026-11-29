/**
 * Bounded, fair read admission to Fedizen's Mastodon REST compatibility API.
 *
 * Coalescing only deduplicates identical paths. A feed with 20 distinct post
 * IDs and a simultaneous Spotlight/moderation load can still open 20+ GETs,
 * receive a burst of 429s and induce queued sockets inside undici. Keep a
 * bounded number of admitted requests across all users, with a per-account
 * ceiling and two reserved slots for strict block/mute reads. Do NOT apply
 * this to writes (which have separate, request-specific authorization).
 */
export type ReadClass = 'ordinary' | 'moderation';
export const FEDIZEN_READ_BUDGET = {
  ordinary: 12,
  reservedModeration: 2,
  perAccountOrdinary: 4,
  perAccountModeration: 6,
  maxWaiting: 64,
  perAccountWaiting: 8,
  ordinaryWaitMs: 1_500,
  moderationWaitMs: 6_000,
  /** A strict block/mute read waits out a Retry-After this short instead of failing closed at once (fedizenGet). */
  moderationHoldMs: 2_000,
} as const;
/** How many reads one caller should run at once for one account: more only queue behind this account's own cap and,
 *  when Fedizen is slower than ordinaryWaitMs, are refused (readStatuses, For You's group posts). */
export const PER_ACCOUNT_READS = FEDIZEN_READ_BUDGET.perAccountOrdinary;

type Pending = {
  account: string;
  priority: ReadClass;
  allowed: () => boolean;
  run: () => Promise<unknown>;
  refused: () => unknown;
  resolve: (v: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
};
export class FedizenReadBudget {
  private ordinary = 0;
  private reserved = 0;
  private readonly accounts = new Map<string, number>();
  private readonly waiting: Pending[] = [];

  constructor(private readonly limits: {
    ordinary: number; reservedModeration: number;
    perAccountOrdinary: number; perAccountModeration: number;
    maxWaiting: number; perAccountWaiting?: number;
    ordinaryWaitMs: number; moderationWaitMs: number;
  } = FEDIZEN_READ_BUDGET) {}

  /** A refused admission MUST return the caller's fail-closed response. */
  schedule<T>(account: string, priority: ReadClass,
    run: () => Promise<T>, refused: () => T, allowed: () => boolean,
  ): Promise<T> {
    if (!allowed()) return Promise.resolve(refused());
    // Queue saturation must not strand an idle slot: a new owner may
    // have available ordinary capacity while 64 waiting tasks belong to
    // already-saturated owners. Strict moderation may also use reserved
    // capacity immediately despite an ordinary wait queue being full.
    const mayStartNow = this.permit({ account, priority }) !== null;
    if (!mayStartNow) {
      // A single active account must not take every waiting position. The
      // limit is per account AND class so a long ordinary feed cannot take
      // strict moderation's queue space. Reserve one quarter of the global
      // waiting slots for moderation; ordinary reads never occupy these.
      const ownQueued = this.waiting.filter(j => j.account === account && j.priority === priority).length;
      const ordinaryQueued = priority === 'ordinary'
        ? this.waiting.filter(j => j.priority === 'ordinary').length : 0;
      const ordinaryQueueLimit = this.limits.maxWaiting - Math.floor(this.limits.maxWaiting / 4);
      if (ownQueued >= (this.limits.perAccountWaiting ?? 8) ||
          this.waiting.length >= this.limits.maxWaiting ||
          (priority === 'ordinary' && ordinaryQueued >= ordinaryQueueLimit)) {
        return Promise.resolve(refused());
      }
    }
    return new Promise<T>(resolve => {
      const job: Pending = { account, priority, run, refused,
        resolve: resolve as (v: unknown) => void, allowed };
      this.waiting.push(job);
      this.pump();
      if (this.waiting.includes(job)) {
        job.timer = setTimeout(() => {
          const index = this.waiting.indexOf(job);
          if (index < 0) return;
          this.waiting.splice(index, 1);
          job.resolve(job.refused());
          this.pump();
        }, priority === 'moderation' ? this.limits.moderationWaitMs : this.limits.ordinaryWaitMs);
      }
    });
  }

  private permit(job: Pick<Pending, 'account' | 'priority'>): 'ordinary' | 'reserved' | null {
    const held = this.accounts.get(job.account) ?? 0;
    const maxAccount = job.priority === 'moderation' ? this.limits.perAccountModeration : this.limits.perAccountOrdinary;
    if (held >= maxAccount) return null;
    if (job.priority === 'moderation' && this.reserved < this.limits.reservedModeration) return 'reserved';
    return this.ordinary < this.limits.ordinary ? 'ordinary' : null;
  }
  private pump() {
    for (;;) {
      // Always give reserved capacity to moderation. Ordinary capacity is
      // otherwise FIFO across classes: endlessly arriving moderation must
      // not starve an older ordinary read while its reserved slots are busy.
      let index = this.waiting.findIndex(j => j.priority === 'moderation' && this.permit(j) === 'reserved');
      if (index === -1) index = this.waiting.findIndex(j => this.permit(j) !== null);
      if (index === -1) return;
      const job = this.waiting.splice(index, 1)[0]!;
      if (job.timer) clearTimeout(job.timer);
      if (!job.allowed()) { job.resolve(job.refused()); continue; }
      const slot = this.permit(job);
      if (!slot) { job.resolve(job.refused()); continue; }
      this[slot]++;
      this.accounts.set(job.account, (this.accounts.get(job.account) ?? 0) + 1);
      const finish = (value: unknown) => {
        // Free the slot before resolving the caller. A subsequent GET
        // started in the same microtask should never see stale capacity.
        this[slot]--;
        const n = (this.accounts.get(job.account) ?? 1) - 1;
        if (n) this.accounts.set(job.account, n);
        else this.accounts.delete(job.account);
        this.pump();
        job.resolve(value);
      };
      void Promise.resolve().then(() => job.allowed() ? job.run() : job.refused())
        .then(finish, () => finish(job.refused()));
    }
  }

  /** Non-sensitive counters for tests and future bounded diagnostics. */
  get snapshot() {
    return { ordinary: this.ordinary, moderation: this.reserved,
      waiting: this.waiting.length, accounts: this.accounts.size };
  }
}

export const fedizenReadBudget = new FedizenReadBudget();
