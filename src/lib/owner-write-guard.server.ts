/**
 * Fail-closed continuation of an exact owner+bearer+consent-generation witness.
 *
 * Long-running write handlers may look up accounts, fetch media, or resolve
 * audiences between the initial owner grant admission and a non-idempotent
 * provider mutation. A previous SQL approval is not a lease: callers MUST
 * invoke the returned guard immediately before each provider write and after
 * its result, never retrying a write with an ambiguous remote outcome.
 *
 * The guard carries no token or browser-selected owner; the captured
 * OwnerReadBatch (with initial canonical SQL check) is the sole authority.
 */
import type { OwnerReadBatch } from './fedizen-owner-batch-witness.server';

export type OwnerWriteGuard = () => Promise<boolean>;

export function ownerWriteGuard(batch: Pick<OwnerReadBatch, 'mayWrite'> | null): OwnerWriteGuard {
  return async () => {
    if (!batch) return false;
    try {
      return (await batch.mayWrite()) === true;
    } catch {
      // DB outage, malformed response, revoked grant, or signal retirement.
      return false;
    }
  };
}
