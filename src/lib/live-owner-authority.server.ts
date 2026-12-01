/**
 * Canonical owner-grant gate for long-lived Fedizen streams and retained
 * Durable Stream replay. The service-only PostgreSQL witness binds the
 * authenticated Atlas owner, full SHA-256 bearer and OAuth consent generation.
 *
 * Disabled mode preserves legacy behavior without an additional SQL read.
 * Verified mode must fail closed on DB errors, stale or incomplete authority.
 * This is NOT an atomic SQL-to-HTTP byte-delivery lease (#325), nor a
 * guarantee about older provider content/audience visibility (#344).
 */
import { tokenFor } from './fedizen.server';
import { beginOwnerReadBatch, ownerWitnessEnabled, type OwnerReadBatch } from './fedizen-owner-batch-witness.server';
import { grantSha256 } from './fedizen-rate-limit';

export type LiveOwnerAuthority = {
  generation: string | null;
  fingerprint: string | null;
  mayPublish(): Promise<boolean>;
};

/** Injection is server-only and used by deterministic owner/SQL race tests. */
export const liveOwnerDeps = {
  enabled: ownerWitnessEnabled,
  connection: tokenFor,
  begin: beginOwnerReadBatch,
  fingerprint: grantSha256,
};

/** Canonical preflight before a private live read or new upstream. */
export async function currentLiveOwnerAuthority(ownerId: string): Promise<LiveOwnerAuthority | null> {
  if (!liveOwnerDeps.enabled())
    return { generation: null, fingerprint: null, mayPublish: async () => true };
  try {
    const connection = await liveOwnerDeps.connection(ownerId);
    if (!connection?.access_token || !connection.cache_generation) return null;
    const batch: OwnerReadBatch | null = await liveOwnerDeps.begin(ownerId, connection);
    if (!batch) return null;
    return {
      generation: connection.cache_generation,
      fingerprint: await liveOwnerDeps.fingerprint(connection.access_token),
      mayPublish: () => batch.mayPublish(),
    };
  } catch { return null; }
}

/** Prevent starting an old captured bearer under a newly valid consent. */
export async function liveGrantMatches(
  authority: LiveOwnerAuthority,
  connection: { access_token: string; cache_generation?: string | null },
): Promise<boolean> {
  if (!liveOwnerDeps.enabled()) return true;
  if (!authority.generation || !authority.fingerprint ||
      connection.cache_generation !== authority.generation || !connection.access_token)
    return false;
  try {
    return (await liveOwnerDeps.fingerprint(connection.access_token)) === authority.fingerprint;
  } catch { return false; }
}

export async function liveMayPublish(authority: LiveOwnerAuthority): Promise<boolean> {
  try { return await authority.mayPublish() === true; } catch { return false; }
}
