/**
 * Single owner-scoped authorization boundary for private Fedizen GET batches.
 *
 * The Supabase session middleware establishes ownerId independently of any
 * browser request field. The *same captured* bearer and consent generation
 * must pass the canonical SQL witness before the provider is contacted AND
 * after all enrichment, just before personally authorized data is returned.
 *
 * No per-post queries, caches of positive SQL decisions, process-wide token
 * registries, retries, new social store, or provider privilege escalation.
 * A failed/ambiguous witness, thrown read or local read-epoch withdrawal
 * returns DENIED with no private body. #325 still requires multi-replica
 * acceptance and atomic network-publication hardening; #344 is distinct.
 */
import {
  beginOwnerReadBatch, type OwnerConnection, type OwnerReadBatch,
} from './fedizen-owner-batch-witness.server';

import { withOwnerReadDispatch } from './owner-read-dispatch.server';

export type PrivateReadResult<T> =
  | { ok: true; value: T }
  | { ok: false };

type Begin = (userId: string, grant: OwnerConnection) => Promise<OwnerReadBatch | null>;

/** Test seam is the final argument; live routes always use the real SQL gate. */
export async function ownerPersonalRead<T>(
  authenticatedOwnerId: string,
  grant: OwnerConnection,
  performOneBoundedBatch: () => Promise<T>,
  begin: Begin = beginOwnerReadBatch,
): Promise<PrivateReadResult<T>> {
  try {
    const authority = await begin(authenticatedOwnerId, grant);
    if (!authority) return { ok: false }; // ZERO provider egress
    const result = await withOwnerReadDispatch(authenticatedOwnerId, grant, authority, performOneBoundedBatch);
    if (await authority.mayPublish() !== true) return { ok: false };
    return { ok: true, value: result };
  } catch {
    // Do not log or return bearer, grant, personally authorized responses,
    // exception details, or a partly populated result.
    return { ok: false };
  }
}
