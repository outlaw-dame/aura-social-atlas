/**
 * Cross-Railway-process admission for Fedizen transport, guarded by
 * ATLAS_FEDIZEN_SHARED_BUDGET=verified (default OFF).
 *
 * REST and Bonfire GraphQL use separate fixed provider limits; this tiny
 * server-only adapter sends one atomic PostgreSQL RPC at the dispatch
 * boundary. PostgreSQL owns the clock, row lock, rolling 60 s ledger and
 * cooldown. No account IDs, paths, tokens, content or IP addresses enter it.
 *
 * When configured but DB is unavailable, a NEW outbound request MUST be
 * refused. Silently reverting to each process's 54/min counter would exceed
 * Fedizen's shared egress-IP limit when Railway adds replicas.
 *
 * Existing local per-user fairness, breaker, mutation single-attempt and
 * exponential retry behavior remain independently enforced.
 */
import { FEDIZEN_INSTANCE_BUDGET, type BudgetClass } from './fedizen-instance-budget';

export type TransportPool = 'rest' | 'graphql';
export type SharedBudgetOutcome = 'admitted' | 'full' | 'unavailable';

let lastErrorLog = 0;
function logUnavailable(stage: 'claim' | 'cooldown') {
  // A fail-closed DB outage can affect many requests: never flood logs.
  const now = Date.now();
  if (now - lastErrorLog < 60_000) return;
  lastErrorLog = now;
  console.warn('Fedizen distributed transport budget unavailable', { stage });
}

export function sharedBudgetEnabled(): boolean {
  return typeof process !== 'undefined' &&
    process.env['ATLAS_FEDIZEN_SHARED_BUDGET'] === 'verified';
}

/** Pure response parser; a malformed or missing RPC result never grants a slot. */
export function parseSharedClaim(result: unknown): SharedBudgetOutcome {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'unavailable';
  const value = result as { admitted?: unknown; wait_ms?: unknown };
  if (typeof value.admitted !== 'boolean' || typeof value.wait_ms !== 'number' ||
      !Number.isInteger(value.wait_ms) || value.wait_ms < 0 || value.wait_ms > 120_000) return 'unavailable';
  if (value.admitted && value.wait_ms !== 0) return 'unavailable';
  if (!value.admitted && value.wait_ms < 1) return 'unavailable';
  return value.admitted ? 'admitted' : 'full';
}

/** No retry: coordination failure must never create an uncontrolled burst. */
export async function claimSharedFedizenBudget(
  pool: TransportPool, cls: BudgetClass,
): Promise<SharedBudgetOutcome> {
  if (!sharedBudgetEnabled()) return 'admitted';
  try {
    const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
    const { data, error } = await supabaseAdmin.rpc('atlas_fedizen_budget_claim', {
      p_kind: pool, p_class: cls, p_limit: Math.min(54, FEDIZEN_INSTANCE_BUDGET.perWindow),
    }).abortSignal(AbortSignal.timeout(3500)).single();
    if (error) { logUnavailable('claim'); return 'unavailable'; }
    const result = parseSharedClaim(data);
    if (result === 'unavailable') logUnavailable('claim');
    return result;
  } catch {
    logUnavailable('claim');
    return 'unavailable';
  }
}

/** Propagate a real provider Retry-After, independently for each pool. */
export async function shareFedizenCooldown(pool: TransportPool, ms: number): Promise<void> {
  if (!sharedBudgetEnabled() || !Number.isFinite(ms) || ms <= 0) return;
  try {
    const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
    const { error } = await supabaseAdmin.rpc('atlas_fedizen_budget_cooldown', {
      p_kind: pool, p_wait_ms: Math.min(120_000, Math.max(1, Math.ceil(ms))),
    }).abortSignal(AbortSignal.timeout(3500));
    if (error) logUnavailable('cooldown');
  } catch { logUnavailable('cooldown'); }
}
