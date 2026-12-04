/**
 * Owner-scoped durable grant verification for personally authorized batches.
 *
 * One canonical, indexed Supabase row is checked immediately BEFORE starting
 * the provider batch and AGAIN before returning any private body. The owner ID
 * originates from authenticated Atlas middleware, never from a browser field.
 *
 * This is not a transactional lease: a disconnect can commit after the last
 * SQL check and before HTTP delivery. It also does not certify social-content
 * visibility or remote older-page revision. #325 and #344 stay open.
 *
 * This incremental boundary is OFF until the SQL migration and two-account,
 * multi-replica acceptance prove it. Never fall back to process cache on SQL
 * errors in verified mode.
 */
import {
  accountKey, accountReadEpoch, accountGrantEpoch, grantSha256,
  isCurrentReadEpoch, isCurrentGrantEpoch, isUsableAccountGrant,
} from './fedizen-rate-limit';

import { capturedRequestSession } from '@/integrations/supabase/request-session.server';

export type OwnerConnection = {
  access_token: string;
  cache_generation?: string | null;
};

export type OwnerGrantCheck = (
  ownerId: string, fullGrantSha256: string, generation: string,
) => Promise<boolean>;

export type OwnerReadBatch = {
  /** Call after ALL enrichment and immediately before returning private bodies. */
  mayPublish(): Promise<boolean>;
  /**
   * Recheck the SAME canonical grant after a legitimate mutation. Mutations
   * invalidate read epochs intentionally; a grant epoch, rather than a read
   * epoch, prevents false denial of successful single-attempt writes.
   */
  mayWrite(): Promise<boolean>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function ownerWitnessEnabled() {
  return process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'] === 'verified';
}

async function currentSqlGrant(
  ownerId: string, fingerprint: string, generation: string,
): Promise<boolean> {
  const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
  const { data, error } = await supabaseAdmin.rpc('atlas_fedizen_grant_matches', {
    p_user_id: ownerId, p_grant_sha256: fingerprint,
    p_generation: generation,
  }).abortSignal(AbortSignal.timeout(2_500));
  // False, malformed data, missing migration, timeout and RLS failure all
  // mean DENIED. Do not read or return a bearer in the RPC response.
  return !error && data === true;
}

/**
 * A source-code seam for deterministic 2-owner and deferred-check tests.
 * Once in verified mode, even a same-bearer new OAuth consent is a different
 * generation. Check process-local epoch before and after each awaited SQL
 * witness: a local social mutation can rotate the read epoch during SQL.
 */
export async function beginOwnerReadBatch(
  ownerId: string, connection: OwnerConnection,
  check: OwnerGrantCheck = currentSqlGrant,
  enforce = ownerWitnessEnabled(),
): Promise<OwnerReadBatch | null> {
  if (!UUID.test(ownerId) || !connection?.access_token) return null;

  const requestSession = capturedRequestSession(ownerId);
  const key = await accountKey(connection.access_token);
  const initialEpoch = accountReadEpoch(key);
  const initialGrantEpoch = accountGrantEpoch(key);
  const currentGrant = () => isUsableAccountGrant(key) &&
    isCurrentGrantEpoch(key, initialGrantEpoch);
  const currentLocal = () => currentGrant() &&
    isCurrentReadEpoch(key, initialEpoch);
  if (!currentLocal()) return null;

  const sessionCurrent = async () => !requestSession || await requestSession();
  if (!enforce) {
    if (!(await sessionCurrent()) || !currentLocal()) return null;
    return {
      mayPublish: async () => currentLocal() && await sessionCurrent() && currentLocal(),
      mayWrite: async () => currentGrant() && await sessionCurrent() && currentGrant(),
    };
  }

  const generation = connection.cache_generation;
  if (!generation || !UUID.test(generation)) return null;

  const fullGrantSha256 = await grantSha256(connection.access_token);
  if (fullGrantSha256.slice(0, 32) !== key || !currentLocal()) return null;

  const verified = async (stillCurrent: () => boolean): Promise<boolean> => {
    if (!stillCurrent()) return false;
    try {
      // Parallel independent authorities. No positive result is reused across
      // admissions, and the original request scope is permanently retired on denial.
      const [grant, session] = await Promise.all([
        check(ownerId, fullGrantSha256, generation), sessionCurrent(),
      ]);
      if (grant !== true || session !== true) return false;
    } catch { return false; }
    return stillCurrent();
  };

  // The first check happens BEFORE ANY private upstream request, including
  // late-start reads that captured a stale process-cached token.
  if (!(await verified(currentLocal))) return null;
  return { mayPublish: () => verified(currentLocal), mayWrite: () => verified(currentGrant) };
}
