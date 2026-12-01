/**
 * Durable Fedizen OWNER grant witness (Phase 10, OFF until staged/verified).
 *
 * An old bearer can survive in another Railway worker's 15-second process
 * cache, even after an atomic disconnect removes the PostgreSQL row. A token
 * hash and process-local grant epoch are not durable owner authorization.
 *
 * Read the current owner row immediately before a multi-GET provider read
 * and again just before publishing its personally authorized bodies.
 * DB reads are per Home/thread BATCH, NOT per status or per HTTP attempt.
 *
 * These checks reduce the cross-process publication race but are not a
 * transactional provider-side authorization lease: a mutation can race
 * between the final SQL witness and response delivery. Issue #325 remains
 * open pending fully fenced transport and multi-replica tests.
 */
import { accountGrantEpoch, accountKey, accountReadEpoch, grantSha256, isCurrentGrantEpoch, isCurrentReadEpoch, isUsableAccountGrant } from './fedizen-rate-limit';

export type FreshOwnerGrant = {
  connected: boolean;
  generation: string | null;
  grantKey: string | null;
};
export type GrantReader = (ownerId: string) => Promise<FreshOwnerGrant>;
export type GrantWitness =
  | { mode: 'legacy' }
  | { mode: 'verified'; ownerId: string; grantKey: string; generation: string;
      /** Full irreversible digest, server-only, used solely in DB RPC body. */
      fullGrantSha256: string };

const GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHORT_HASH = /^[0-9a-f]{32}$/;

export function durableOwnerGrantWitnessEnabled(): boolean {
  return typeof process !== 'undefined' &&
    process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'] === 'verified';
}

async function liveGrant(ownerId: string, read?: GrantReader): Promise<FreshOwnerGrant> {
  if (read) return read(ownerId);
  const { deviceCacheConnection } = await import('./fedizen.server');
  return deviceCacheConnection(ownerId);
}

export async function captureOwnerGrantWitness(
  ownerId: string, bearer: string,
  read?: GrantReader,
  enabled = durableOwnerGrantWitnessEnabled(),
): Promise<GrantWitness | null> {
  if (!ownerId || !bearer) return null;
  if (!enabled) return { mode: 'legacy' };
  const fingerprint = await grantSha256(bearer);
  const key = fingerprint.slice(0, 32);
  if (!SHORT_HASH.test(key) || !isUsableAccountGrant(key)) return null;
  try {
    const fresh = await liveGrant(ownerId, read);
    if (!fresh.connected || fresh.grantKey !== key ||
        typeof fresh.generation !== 'string' || !GENERATION.test(fresh.generation)) return null;
    return { mode: 'verified', ownerId, grantKey: key,
      generation: fresh.generation, fullGrantSha256: fingerprint };
  } catch { return null; }
}

export async function isCurrentOwnerGrantWitness(
  witness: GrantWitness | null,
  read?: GrantReader,
): Promise<boolean> {
  if (!witness) return false;
  if (witness.mode === 'legacy') return true;
  if (!isUsableAccountGrant(witness.grantKey)) return false;
  try {
    if (read) {
      // Injection seam for deterministic multi-worker race fixtures.
      const fresh = await liveGrant(witness.ownerId, read);
      return fresh.connected && fresh.grantKey === witness.grantKey &&
        fresh.generation === witness.generation;
    }
    // Recheck one indexed owner row, with no access_token SELECT or transfer
    // through PostgREST. Missing migration, ambiguous result, timeout and
    // stale row all fail closed; never revert to an in-memory grant.
    const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
    const { data, error } = await supabaseAdmin.rpc('atlas_fedizen_grant_matches', {
      p_user_id: witness.ownerId, p_grant_sha256: witness.fullGrantSha256,
      p_generation: witness.generation,
    }).abortSignal(AbortSignal.timeout(2_500));
    return !error && data === true;
  } catch { return false; }
}

/**
 * Do not treat an awaited distributed grant check as the final publisher
 * witness. A same-process social mutation may invalidate the read epoch
 * while the SQL call is pending without rotating the OAuth generation.
 * Check local authority both BEFORE and AFTER the async DB witness.
 */
export async function mayPublishAfterDurableGrantCheck(
  localCurrent: () => boolean,
  witness: GrantWitness | null,
  check: (candidate: GrantWitness | null) => Promise<boolean> = isCurrentOwnerGrantWitness,
): Promise<boolean> {
  if (!localCurrent()) return false;
  if (!(await check(witness))) return false;
  return localCurrent();
}

/**
 * One authority witness per OWNER/BATCH, not one per status or outbound
 * request. No value leaves the caller if another Atlas worker has withdrawn
 * the grant during a provider read or local social state changes while SQL
 * is being checked. `read` may throw; the caller retains its existing
 * network error policy and no exception contents are logged here.
 *
 * When disabled this adds no DB requests but STILL fences known local
 * read epochs; retained network failures do not authorize old body data.
 */
export type OwnerReadBatchResult<T> =
  | { authorized: true; value: T }
  | { authorized: false; providerDenial?: 'expired' | 'needs-permission'; superseded?: true };

export async function authorizedOwnerReadBatch<T>(
  ownerId: string, bearer: string, read: () => Promise<T>,
  authority: {
    capture?: typeof captureOwnerGrantWitness;
    confirm?: typeof isCurrentOwnerGrantWitness;
    /** Only returns a fixed, bodyless provider 401/403 denial. Content
     *  is NEVER returned from an unverified grant, regardless of callback. */
    denialOf?: (value: T) => 'expired' | 'needs-permission' | null;
  } = {},
): Promise<OwnerReadBatchResult<T>> {
  const key = await accountKey(bearer);
  // Read epoch means local content changed; grant epoch means OAuth was
  // retired/replaced. Do not treat an ordinary like as a revoked grant.
  const readEpoch = accountReadEpoch(key);
  const grantEpoch = accountGrantEpoch(key);
  const grantCurrent = () => isUsableAccountGrant(key) &&
    isCurrentGrantEpoch(key, grantEpoch);
  const readCurrent = () => isCurrentReadEpoch(key, readEpoch);
  const witness = await (authority.capture ?? captureOwnerGrantWitness)(ownerId, bearer);
  if (!witness || !grantCurrent()) return { authorized: false };
  if (!readCurrent()) return { authorized: false, superseded: true };
  const value = await read();
  // Definitive provider 401/403 denies every private body.
  const providerDenial = authority.denialOf?.(value);
  if (providerDenial === 'expired' || providerDenial === 'needs-permission')
    return { authorized: false, providerDenial };
  // Even after a local content mutation we MUST check the independent
  // durable owner witness: an external revocation can overlap that write.
  if (!grantCurrent()) return { authorized: false };
  if (!(await (authority.confirm ?? isCurrentOwnerGrantWitness)(witness)))
    return { authorized: false };
  if (!grantCurrent()) return { authorized: false };
  if (!readCurrent()) return { authorized: false, superseded: true };
  return { authorized: true, value };
}

/**
 * Negative provider authorizations have no private content. Classify only
 * fixed 401/403 reasons, never pass the original result through a failed
 * SQL postflight. A successful 200, 429, timeout, or client-derived error
 * cannot be upgraded into a definitive denial.
 */
export function bodylessProviderDenial(value: unknown): 'expired' | 'needs-permission' | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.error !== 'expired' && record.error !== 'needs-permission') return null;
  for (const property of ['posts', 'notices', 'conversations', 'groups', 'people', 'circles', 'audiences', 'tags']) {
    const items = record[property];
    if (Array.isArray(items) && items.length > 0) return null;
  }
  return record.error;
}
