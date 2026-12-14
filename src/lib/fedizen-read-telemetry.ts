/**
 * Process-local, privacy-preserving summary of outbound Fedizen REST reads.
 *
 * A single bounded report per active minute replaces request-by-request
 * latency guessing. Only routes already redacted by readRoute() may be passed
 * here: never tokens, owner IDs, queries, account names, response bodies or
 * raw URLs. This does NOT measure total browser-to-visible-content latency,
 * and is NOT a cross-replica global rate limiter.
 */
export const FEDIZEN_READ_METRICS_WINDOW_MS = 60_000;
const ROUTE_LIMIT = 48;
const OVERFLOW = '/api/:x';
const HISTOGRAM_MS = [50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 20_000] as const;
const MAX_LATENCY_MS = 120_000;

/** Only known structural path segments and the redacted placeholder. */
const STRUCTURAL = new Set([
  'api', 'v1', 'v2', 'v1-bonfire', ':x', 'accounts', 'statuses',
  'timelines', 'home', 'public', 'local', 'tag', 'list', 'notifications',
  'blocks', 'mutes', 'bookmarks', 'favourites', 'conversations',
  'markers', 'lists', 'follow_requests', 'followed_tags', 'tags',
  'polls', 'search', 'instance', 'filters', 'groups', 'grouped_notifications',
  'lookup', 'relationships', 'verify_credentials', 'following', 'followers',
  'featured_tags', 'context', 'favourited_by', 'reblogged_by', 'history',
]);
function safeRoute(route: string): string {
  if (!/^\/api\/(?:v1|v2|v1-bonfire)\//.test(route) || route.length > 160 ||
      route.includes('?') || route.includes('%') ||
      route.split('/').some((part, i) => i > 0 && !STRUCTURAL.has(part))) {
    return OVERFLOW;
  }
  return route;
}
type Counter = {
  total: number; rateLimited: number; errors: number; unauthorized: number; forbidden: number;
  totalMs: number; maxMs: number; histogram: number[];
};
export type FedizenRouteMetric = {
  route: string; requests: number; rateLimited: number; errors: number; unauthorized: number; forbidden: number;
  meanMs: number; maxMs: number; p50UpperMs: number | null;
  p95UpperMs: number | null; p99UpperMs: number | null;
};
/** `budget`: no room left in Atlas's share of Fedizen's per-minute limit (fedizen-instance-budget.ts). */
export type LocalReadRefusal = 'cooldown' | 'capacity' | 'stale' | 'budget';
export type FedizenReadReport = {
  windowMs: number; requests: number; rateLimited: number;
  errors: number; unauthorized: number; forbidden: number; routes: FedizenRouteMetric[];
  /** Caller-visible local refusals; never confused with real upstream 429s. */
  localRefusals: Record<LocalReadRefusal, number>;
  /** The `budget` refusals by class (fedizen-instance-budget.ts), when any: which kind of read found no room. */
  budgetByClass?: Partial<Record<'priority' | 'ordinary' | 'detail' | 'background', number>>;
};
const empty = (): Counter => ({ total: 0, rateLimited: 0, errors: 0, unauthorized:0, forbidden:0,
  totalMs: 0, maxMs: 0, histogram: new Array(HISTOGRAM_MS.length + 1).fill(0) });
function percentileUpper(counts: number[], fraction: number, total: number): number | null {
  const target = Math.ceil(total * fraction);
  let running = 0;
  for (let i = 0; i < counts.length; i++) {
    running += counts[i] ?? 0;
    if (running >= target) return HISTOGRAM_MS[i] ?? null; // beyond highest bucket
  }
  return null;
}

export class FedizenReadMetrics {
  private start: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly counters = new Map<string, Counter>();
  private localRefusals: Record<LocalReadRefusal, number> = {
    cooldown: 0, capacity: 0, stale: 0, budget: 0,
  };
  private budgetByClass: Partial<Record<'priority' | 'ordinary' | 'detail' | 'background', number>> = {};
  constructor(
    private readonly emit: (report: FedizenReadReport) => void = report =>
      console.info('Fedizen read metrics (aggregated, redacted) '+JSON.stringify(report)),
    private readonly windowMs = FEDIZEN_READ_METRICS_WINDOW_MS,
  ) {}

  private scheduleFlush(): void {
    // Railway's Node process can flush a completed, quiet window. Workers
    // might not keep running after an HTTP response: explicit read-time
    // flush remains the fallback. Exactly one unref'ed timer per window.
    if (typeof process === 'undefined' || !process.versions?.node || this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.windowMs);
    // In DOM typings setTimeout returns a number; on Node it is a Timeout
    // with unref(). Avoid requiring Node types in the shared TypeScript build.
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private beginWindow(now: number): void {
    if (this.start !== null && now - this.start >= this.windowMs) this.flush(now);
    if (this.start === null) {
      this.start = now;
      this.scheduleFlush();
    }
  }

  /** Logical requests refused before dispatch or due to invalidated state. */
  recordRefusal(kind: LocalReadRefusal, now = Date.now(), budgetClass?: 'priority' | 'ordinary' | 'detail' | 'background'): void {
    if (!Number.isFinite(now)) return;
    this.beginWindow(now);
    this.localRefusals[kind]++;
    if (kind === 'budget' && budgetClass) this.budgetByClass[budgetClass] = (this.budgetByClass[budgetClass] ?? 0) + 1;
  }

  /** One call for each real outbound fetch, including failures and 429s. */
  record(redactedRoute: string, status: number, elapsedMs: number, now = Date.now()): void {
    if (!Number.isFinite(now) || !Number.isFinite(elapsedMs)) return;
    this.beginWindow(now);
    const safe = safeRoute(redactedRoute);
    const route = this.counters.has(safe) || this.counters.size < ROUTE_LIMIT - 1 ? safe : OVERFLOW;
    const counter = this.counters.get(route) ?? empty();
    const ms = Math.min(MAX_LATENCY_MS, Math.max(0, Math.round(elapsedMs)));
    counter.total++;
    if (status === 429) counter.rateLimited++;
    if (status === 401) counter.unauthorized++;
    if (status === 403) counter.forbidden++;
    if (status === 0 || status >= 500) counter.errors++;
    counter.totalMs += ms;
    counter.maxMs = Math.max(counter.maxMs, ms);
    const slot = HISTOGRAM_MS.findIndex(bound => ms <= bound);
    counter.histogram[slot < 0 ? HISTOGRAM_MS.length : slot]++;
    this.counters.set(route, counter);
  }

  /** One summary per completed active window, never one line per request. */
  flush(now = Date.now()): FedizenReadReport | null {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.start === null || (
      this.counters.size === 0 && !Object.values(this.localRefusals).some(Boolean)
    )) return null;
    const routes = Array.from(this.counters, ([route, c]): FedizenRouteMetric => ({
      route, requests: c.total, rateLimited: c.rateLimited, errors: c.errors, unauthorized:c.unauthorized, forbidden:c.forbidden,
      meanMs: Math.round(c.totalMs / c.total), maxMs: c.maxMs,
      p50UpperMs: percentileUpper(c.histogram, .5, c.total),
      p95UpperMs: percentileUpper(c.histogram, .95, c.total),
      p99UpperMs: percentileUpper(c.histogram, .99, c.total),
    })).sort((a, b) => b.requests - a.requests);
    const report: FedizenReadReport = {
      windowMs: Math.max(0, now - this.start),
      requests: routes.reduce((n, r) => n + r.requests, 0),
      rateLimited: routes.reduce((n, r) => n + r.rateLimited, 0),
      errors: routes.reduce((n, r) => n + r.errors, 0),
      unauthorized:routes.reduce((n,r)=>n+r.unauthorized,0),
      forbidden:routes.reduce((n,r)=>n+r.forbidden,0),
      routes,
      localRefusals: { ...this.localRefusals },
      ...(Object.keys(this.budgetByClass).length ? { budgetByClass: { ...this.budgetByClass } } : {}),
    };
    this.counters.clear();
    this.localRefusals = { cooldown: 0, capacity: 0, stale: 0, budget: 0 };
    this.budgetByClass = {};
    this.start = null;
    // Telemetry must never change whether an authorized application read succeeds.
    try { this.emit(report); } catch { /* logging is best-effort */ }
    return report;
  }
}

/** One process: telemetry is not shared across Railway replicas. */
export const fedizenReadMetrics = new FedizenReadMetrics();
