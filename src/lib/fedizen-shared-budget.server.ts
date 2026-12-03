/**
 * Optional cross-replica Fedizen egress limiter.
 *
 * Off by default. Set ATLAS_FEDIZEN_SHARED_BUDGET=verified on EVERY Atlas
 * replica only AFTER applying its service-only SQL migration to THAT
 * deployment's control-plane database and running the two-replica canary.
 * Never use a client JWT here; the RPC is service_role-only.
 */
import {
  type BudgetClass, type ReadBudgetReservation,
  type FedizenInstanceBudget, FEDIZEN_INSTANCE_BUDGET,
} from './fedizen-instance-budget';
import { recordStagingBudgetOutcome } from './staging-budget-evidence.server';

type Lane = 'rest' | 'graphql';

export const sharedFedizenBudgetEnabled = () =>
  process.env['ATLAS_FEDIZEN_SHARED_BUDGET'] === 'verified';

async function admin() {
  return (await import('@/integrations/supabase/client.server')).supabaseAdmin;
}

/** Return a conservative refusal when SQL is missing/slow/ambiguous.
 * A count is consumed once admitted even if dispatch is later cancelled,
 * to avoid distributed refunds accidentally releasing another process's slot.
 * The local reservation, which can be safely refunded, remains separate.
 */
export async function claimSharedFedizenBudget(
  kind: Lane,
  cls: BudgetClass,
): Promise<boolean> {
  if (!sharedFedizenBudgetEnabled()) return true;
  try {
    const db = await admin();
    const { data, error } = await db.rpc('atlas_fedizen_budget_claim', {
      p_kind: kind,
      p_class: cls,
      // Never exceed the known upstream 60/min budget even if the operator
      // raises the local per-replica ceiling. Leave >=6 for uncertainty.
      p_limit: Math.min(54, FEDIZEN_INSTANCE_BUDGET.perWindow),
    }).abortSignal(AbortSignal.timeout(2_500));
    const row = !error && Array.isArray(data) && data.length === 1 ? data[0] : null;
    const admitted = row?.admitted === true && row.wait_ms === 0;
    const deferred = row?.admitted === false && Number.isInteger(row.wait_ms) && row.wait_ms > 0;
    recordStagingBudgetOutcome(kind, admitted ? 'admitted' : deferred ? 'deferred' : 'unavailable');
    return admitted;
  } catch {
    recordStagingBudgetOutcome(kind, 'unavailable');
    return false; // server/control-plane failure cannot become a permit
  }
}

/** One local slot + one durable, globally shared SQL slot per HTTP attempt.
 * Claims occur as close to dispatch as the caller's epoch validation allows.
 */
export async function reserveFedizenBudget(
  kind: Lane, cls: BudgetClass, local: FedizenInstanceBudget,
): Promise<ReadBudgetReservation | null> {
  const reservation = await local.reserve(cls);
  if (!reservation) return null;
  if (await claimSharedFedizenBudget(kind, cls)) return reservation;
  reservation.cancel();
  return null;
}

/** Writes are never retried automatically; with shared mode on, avoid
 * silently overrunning the upstream minute by refusing BEFORE dispatch.
 * Legacy single-process behavior is unchanged while the flag is OFF.
 */
export async function spendFedizenBudget(
  kind: Lane, local: FedizenInstanceBudget,
): Promise<boolean> {
  if (!(await claimSharedFedizenBudget(kind, 'priority'))) return false;
  local.spend();
  return true;
}

/** Propagate one provider Retry-After to other replicas, without logging
 * tokens or account IDs. Local cooldown applies immediately even if SQL
 * fails; the shared claim may continue to allow requests after a SQL outage
 * only when shared mode is OFF.
 */
export async function noteSharedFedizenRateLimited(
  kind: Lane, ms: number, local: FedizenInstanceBudget,
): Promise<void> {
  local.noteLimited(ms);
  if (!sharedFedizenBudgetEnabled() || !Number.isFinite(ms) || ms <= 0) return;
  try {
    const db = await admin();
    await db.rpc('atlas_fedizen_budget_cooldown', {
      p_kind: kind, p_wait_ms: Math.min(120_000, Math.max(1, Math.ceil(ms))),
    }).abortSignal(AbortSignal.timeout(2_500));
  } catch {
    // Admission still consults the shared SQL source, never assumes a
    // failed remote cooldown update means the provider is ready.
  }
}
