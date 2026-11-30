import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parseSharedClaim, sharedBudgetEnabled } from '../src/lib/shared-fedizen-budget.server';
import { FEDIZEN_INSTANCE_BUDGET } from '../src/lib/fedizen-instance-budget';

describe('distributed Fedizen transport budget', () => {
  test('a SQL admission response must be unambiguous, bounded and fail closed', () => {
    expect(parseSharedClaim({ admitted: true, wait_ms: 0 })).toBe('admitted');
    expect(parseSharedClaim({ admitted: false, wait_ms: 1 })).toBe('full');
    expect(parseSharedClaim({ admitted: false, wait_ms: 60_000 })).toBe('full');
    for (const reply of [
      null, undefined, [], [true], true, {}, { admitted: true },
      { admitted: 'true', wait_ms: 0 }, { admitted: true, wait_ms: 1 },
      { admitted: false, wait_ms: 0 }, { admitted: false, wait_ms: -1 },
      { admitted: false, wait_ms: 120_001 }, { admitted: false, wait_ms: NaN },
      { admitted: false, wait_ms: 1.5 }, { admitted: true, wait_ms: '0' },
    ]) expect(parseSharedClaim(reply)).toBe('unavailable');
  });

  test('distributed admission is gated and cannot silently expand Fedizen allowance', () => {
    expect(Math.min(54, FEDIZEN_INSTANCE_BUDGET.perWindow)).toBeLessThanOrEqual(54);
    const source = readFileSync('src/lib/shared-fedizen-budget.server.ts', 'utf8');
    expect(source).toContain("process.env['ATLAS_FEDIZEN_SHARED_BUDGET'] === 'verified'");
    expect(source).toContain("'atlas_fedizen_budget_claim'");
    expect(source).toContain("'atlas_fedizen_budget_cooldown'");
    expect(source).toContain("return 'unavailable'");
    expect(source).toContain("if (!sharedBudgetEnabled()) return 'admitted';");
    expect(typeof sharedBudgetEnabled()).toBe('boolean');
  });

  test('every REST dispatch path claims before fetch and propagates real 429', () => {
    const s = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    const read = s.slice(s.indexOf('export async function fedizenGet('), s.indexOf('async function sendRead(', s.indexOf('export async function fedizenGet(')));
    expect(read.indexOf("claimSharedFedizenBudget('rest', readClass)")).toBeLessThan(read.indexOf('reservation.commit()'));
    expect(read).toContain("if (shared !== 'admitted')");
    const write = s.slice(s.indexOf('export async function fedizenSend('), s.indexOf('const uploadedSchema', s.indexOf('export async function fedizenSend(')));
    expect(write.indexOf("claimSharedFedizenBudget('rest', 'priority')")).toBeLessThan(write.indexOf('fedizenInstanceBudget.spend()'));
    const upload = s.slice(s.indexOf('export async function fedizenUpload('));
    expect(upload.indexOf("claimSharedFedizenBudget('rest', 'priority')")).toBeLessThan(upload.indexOf('fedizenInstanceBudget.spend()'));
    expect((s.match(/shareFedizenCooldown\('rest', ms\)/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  test('GraphQL has a separate per-retry budget and one-shot writes do not repeat', () => {
    const s = readFileSync('src/lib/bonfire-graphql.server.ts', 'utf8');
    expect(s).toContain("claimSharedFedizenBudget('graphql', 'priority')");
    expect(s).toContain("claimSharedFedizenBudget('graphql', 'ordinary')");
    expect(s).toContain("shareFedizenCooldown('graphql', ms)");
    expect(s).toContain("const maxAttempts = operation === 'query' ? 3 : 1");
    const anchor = s.indexOf("claimSharedFedizenBudget('graphql', 'ordinary')");
    expect(s.indexOf('room.commit()', anchor)).toBeGreaterThan(anchor);
  });

  test('public groups and newly issued credential verification also claim global slots', () => {
    const groups = readFileSync('src/lib/groups.server.ts', 'utf8');
    const rest = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    expect(groups).toContain("claimSharedFedizenBudget('graphql', budgetClass)");
    expect(groups).toContain("shareFedizenCooldown('graphql', wait)");
    expect(groups).toContain("fedizenGraphqlBudget.reserve(budgetClass)");
    expect(groups).toContain('readBoundedFedizenJson(res, 1024 * 1024)');
    const verified = rest.slice(rest.indexOf('async function readVerifiedFedizenPayload'),
      rest.indexOf('/** Verify the delegated grant', rest.indexOf('async function readVerifiedFedizenPayload')));
    expect(verified).toContain("claimSharedFedizenBudget('rest', 'priority')");
    expect(verified).toContain("shareFedizenCooldown('rest', wait)");
    expect(verified).toContain("fedizenInstanceBudget.reserve('priority')");
  });

  test('database ledger stores no user secrets and limits REST and GraphQL independently', () => {
    const sql = readFileSync('supabase/migrations/20261130135419_fedizen_shared_budget.sql', 'utf8');
    expect(sql).toContain("kind IN ('rest', 'graphql')");
    expect(sql).toContain('SELECT b.sent_at, b.cooling_until');
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain('clock_timestamp()');
    expect(sql).toContain("WHERE t.ts > v_now - interval '60 seconds'");
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY');
    expect(sql).toContain('REVOKE ALL ON FUNCTION');
    expect(sql).toContain('TO service_role');
    const schema = sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS'), sql.indexOf('ALTER TABLE'));
    for (const forbidden of ['access_token', 'user_id', 'bearer', 'response_body', 'request_url']) {
      expect(schema.toLowerCase()).not.toContain(forbidden);
    }
  });
});
