import { describe, expect, test } from 'bun:test';
import { FedizenReadMetrics, FEDIZEN_READ_METRICS_WINDOW_MS, type FedizenReadReport } from '../src/lib/fedizen-read-telemetry';
import { readRoute } from '../src/lib/fedizen.server';

describe('process-local privacy-preserving Fedizen upstream telemetry', () => {
  test('aggregates bounded latency buckets and 429s without retaining individual read data', () => {
    const reports: FedizenReadReport[] = [];
    const t = new FedizenReadMetrics(r => reports.push(r));
    const base = 100_000;
    t.record(readRoute('/api/v1/accounts/alice/statuses?limit=20'), 200, 80, base);
    t.record(readRoute('/api/v1/accounts/bob/statuses?limit=20'), 429, 4_700, base + 10);
    t.record(readRoute('/api/v1/mutes?limit=80'), 503, 11_000, base + 20);
    const report = t.flush(base + 22);
    expect(reports).toHaveLength(1);
    expect(report?.requests).toBe(3);
    expect(report?.rateLimited).toBe(1);
    expect(report?.errors).toBe(1);
    const accounts = report?.routes.find(r => r.route === '/api/v1/accounts/:x/statuses');
    expect(accounts).toMatchObject({ requests: 2, rateLimited: 1, errors: 0,
      meanMs: 2390, maxMs: 4700, p50UpperMs: 100, p95UpperMs: 5000 });
    expect(JSON.stringify(report)).not.toContain('alice');
    expect(JSON.stringify(report)).not.toContain('bob');
    expect(t.flush()).toBeNull();
  });

  test('flushes at a minute boundary without timers or a log line per request', () => {
    const reports: FedizenReadReport[] = [];
    const t = new FedizenReadMetrics(r => reports.push(r));
    for (let n = 0; n < 1_000; n++) t.record('/api/v1/blocks', 200, 120, 1_000 + n);
    expect(reports).toHaveLength(0);
    t.record('/api/v1/blocks', 429, 2_000, 1_000 + FEDIZEN_READ_METRICS_WINDOW_MS);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.requests).toBe(1_000);
    expect(reports[0]?.rateLimited).toBe(0);
    expect(t.flush(62_000)?.requests).toBe(1);
    expect(reports).toHaveLength(2);
  });

  test('a quiet, completed Node window produces one report without another incoming request', async () => {
    const reports: FedizenReadReport[] = [];
    const t = new FedizenReadMetrics(r => reports.push(r), 25);
    t.record('/api/v1/blocks', 200, 85);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.requests).toBe(1);
    expect(reports[0]?.routes[0]?.p95UpperMs).toBe(100);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(reports).toHaveLength(1); // no recurring idle timer
    expect(t.flush()).toBeNull();
  });

  test('distinguishes local cooldown, queue overload and stale invalidations from upstream 429s', () => {
    const reports: FedizenReadReport[] = [];
    const metrics = new FedizenReadMetrics(report => reports.push(report));
    metrics.record('/api/v1/mutes', 429, 1_800, 10_000);
    metrics.recordRefusal('cooldown', 10_001);
    metrics.recordRefusal('cooldown', 10_002);
    metrics.recordRefusal('capacity', 10_003);
    metrics.recordRefusal('stale', 10_004);
    const report = metrics.flush(10_100);
    expect(report).toMatchObject({
      requests: 1,
      rateLimited: 1,
      localRefusals: { cooldown: 2, capacity: 1, stale: 1 },
    });
    expect(reports).toHaveLength(1);
    expect(metrics.flush()).toBeNull();
    metrics.record('/api/v1/mutes', 200, 50, 10_200);
    expect(metrics.flush(10_300)?.localRefusals).toEqual({
      cooldown: 0, capacity: 0, stale: 0, budget: 0,
    });
  });

  test('budget refusals say which class of read found no room, and only when there were any', () => {
    const metrics = new FedizenReadMetrics(() => {});
    metrics.recordRefusal('budget', 20_001, 'detail');
    metrics.recordRefusal('budget', 20_002, 'detail');
    metrics.recordRefusal('budget', 20_003, 'background');
    metrics.recordRefusal('cooldown', 20_004);
    const report = metrics.flush(20_100);
    expect(report?.localRefusals.budget).toBe(3);
    expect(report?.budgetByClass).toEqual({ detail: 2, background: 1 });
    metrics.recordRefusal('stale', 20_200);
    expect(metrics.flush(20_300)?.budgetByClass).toBeUndefined();
  });

  test('local refusals with no outbound requests still produce exactly one bounded report', () => {
    const metrics = new FedizenReadMetrics(() => {});
    for (let i = 0; i < 1000; i++) metrics.recordRefusal('capacity', 4_000);
    const report = metrics.flush(5_000);
    expect(report?.requests).toBe(0);
    expect(report?.routes).toEqual([]);
    expect(report?.localRefusals.capacity).toBe(1000);
    expect(metrics.flush()).toBeNull();
  });

  test('unredacted or malformed routes collapse to a fixed overflow category', () => {
    const t = new FedizenReadMetrics(() => {});
    for (const path of [
      '/api/v1/accounts/secretuser/statuses', '/api/v1/search?q=private',
      '/api/v1/accounts/%40someone', 'https://fedizen.net/api/v1/mutes',
      '/hidden/VeryPrivate', '/api/v1/accounts/abc123/statuses',
    ]) t.record(path, 200, 10, 1_000);
    const report = t.flush(1_100);
    expect(report?.requests).toBe(6);
    expect(report?.routes).toHaveLength(1);
    expect(report?.routes[0]?.route).toBe('/api/:x');
    expect(JSON.stringify(report)).not.toMatch(/secretuser|someone|private|abc123/i);
  });

  test('bounds category growth and stays functional after injected telemetry failure', () => {
    const t = new FedizenReadMetrics(() => { throw new Error('logger unavailable'); });
    const roots = ['accounts','statuses','timelines','blocks','mutes','lists','groups','bookmarks',
      'notifications','favourites','conversations','markers','follow_requests','followed_tags','tags'];
    for (let n = 0; n < 100; n++) {
      t.record('/api/v1/' + roots[n % roots.length] + '/' + roots[Math.floor(n / roots.length) % roots.length], 200, 1_000, 2_000);
    }
    const report = t.flush(2_500);
    expect(report?.requests).toBe(100);
    expect(report?.routes.length).toBeLessThanOrEqual(48);
    expect(report?.routes.some(r => r.route === '/api/:x')).toBe(true);
    t.record('/api/v1/mutes', 200, 8, 2_600);
    expect(t.flush(2_700)?.requests).toBe(1);
  });
});

test('separates upstream authorization refusals from rate limits, transport failures and local refusals',()=>{
 const metrics=new FedizenReadMetrics(()=>{});
 const now=1000;
 for(const status of [200,401,403,429,503,0])metrics.record('/api/v1/accounts/verify_credentials',status,80,now);
 metrics.record('/api/v1/mutes',403,90,now);
 metrics.recordRefusal('stale',now);
 const report=metrics.flush(now+100);
 expect(report).toMatchObject({requests:7,unauthorized:1,forbidden:2,rateLimited:1,errors:2,localRefusals:{stale:1}});
 expect(report?.routes.find(r=>r.route==='/api/v1/accounts/verify_credentials')).toMatchObject({requests:6,unauthorized:1,forbidden:1,rateLimited:1,errors:2});
 metrics.record('/api/v1/accounts/verify_credentials',200,80,now+101);
 expect(metrics.flush(now+102)).toMatchObject({unauthorized:0,forbidden:0});
});
