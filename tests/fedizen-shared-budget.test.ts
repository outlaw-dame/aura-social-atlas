import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = (path: string) => readFileSync(path, 'utf8');

describe('opt-in, globally shared Fedizen egress budget #325', () => {
  test('every upstream REST read, identity proof, write, media and translated status is covered', () => {
    const server = source('src/lib/fedizen.server.ts');
    expect(server.match(/reserveFedizenBudget\('rest'/g)?.length).toBe(3);
    expect(server.match(/spendFedizenBudget\('rest'/g)?.length).toBe(2);
    expect(server.match(/noteSharedFedizenRateLimited\('rest'/g)?.length).toBe(5);
    const identity = server.slice(server.indexOf('async function readVerifiedFedizenPayload'), server.indexOf('export async function verifyFedizenReadGrant'));
    expect(identity).toContain("reserveFedizenBudget('rest', 'priority', fedizenInstanceBudget)");
    expect(identity).toContain('scope.mayDispatch()');
    expect(identity).not.toContain('fedizenInstanceBudget.spend();');
    expect(server).not.toContain('fedizenInstanceBudget.spend();');
  });
  test('GraphQL queries, mutations and 429s use the same SQL lane', () => {
    const gql = source('src/lib/bonfire-graphql.server.ts');
    expect(gql).toContain("reserveFedizenBudget('graphql', 'ordinary', fedizenGraphqlBudget)");
    expect(gql).toContain("spendFedizenBudget('graphql', fedizenGraphqlBudget)");
    expect(gql).toContain("noteSharedFedizenRateLimited('graphql', ms, fedizenGraphqlBudget)");
    expect(gql).not.toContain('fedizenGraphqlBudget.spend();');
  });
  test('shared reservation is fail closed, bounded and release-safe', () => {
    const src = source('src/lib/fedizen-shared-budget.server.ts');
    expect(src).toContain("process.env['ATLAS_FEDIZEN_SHARED_BUDGET'] === 'verified'");
    expect(src).toContain("Math.min(54, FEDIZEN_INSTANCE_BUDGET.perWindow)");
    expect(src).toContain("AbortSignal.timeout(2_500)");
    expect(src).toContain("return false; // server/control-plane failure cannot become a permit");
    expect(src).toContain('reservation.cancel();');
    expect(src).toContain("await claimSharedFedizenBudget(kind, 'priority')");
    expect(src).not.toContain('p_user_id');
    expect(src).not.toContain('access_token');
  });
  test('database migration has one RLS-protected row for each provider API lane', () => {
    const sql = source('supabase/migrations/20261201091500_fedizen_shared_instance_budget.sql');
    expect(sql).toContain("PRIMARY KEY CHECK (kind IN ('rest', 'graphql'))");
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY');
    expect(sql).toContain('SECURITY INVOKER');
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain('v_now := clock_timestamp()');
    expect(sql).toContain('p_limit > 54');
    expect(sql).toContain("FROM PUBLIC, anon, authenticated");
    expect(sql).toContain('TO service_role;');
    expect(sql).not.toContain('SECURITY DEFINER');
  });
  test('shared SQL admission uses the per-process pool’s class rule and constants (no drift)', () => {
    const sql = source('supabase/migrations/20261202060000_fedizen_shared_budget_classes.sql');
    const { FEDIZEN_INSTANCE_BUDGET: L } = require('../src/lib/fedizen-instance-budget');
    expect(sql).toContain(`c_reserve CONSTANT integer := ${L.priorityReserve};`);
    expect(sql).toContain(`c_detail_share CONSTANT numeric := ${L.detailShare};`);
    expect(sql).toContain(`c_background_share CONSTANT numeric := ${L.backgroundShare};`);
    expect(L.backgroundCeiling).toBe(2 / 3);
    expect(sql).toContain('c_background_ceiling CONSTANT numeric := 2.0 / 3.0;');
    // Own shares count only that class; ceilings count the whole window; old timestamps and cooldown are kept.
    expect(sql).toContain('WHERE u.cls = p_class');
    expect(sql).toContain("array_fill('priority'::text, ARRAY[cardinality(sent_at)])");
    expect(sql).not.toMatch(/cooling_until\s*=/);
    expect(sql).toContain('CHECK (cardinality(sent_class) = cardinality(sent_at))');
    expect(sql).toContain('SECURITY INVOKER');
    expect(sql).not.toContain('SECURITY DEFINER');
    expect(sql).toContain('FROM PUBLIC, anon, authenticated');
  });
});
