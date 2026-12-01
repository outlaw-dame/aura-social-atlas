/**
 * Internal, server-only gate for native Bonfire GraphQL + REST hydration.
 *
 * A native Me query does NOT authorize a later Home/notifications response:
 * the underlying Atlas/Fedizen grant can be replaced in another process
 * while a verified identity call, GraphQL cursor or REST media fetch waits.
 *
 * Supabase authentication and owner-intent checking occur in the calling
 * server function before this helper. The owner ID MUST come from its
 * authenticated Supabase middleware, NEVER from untrusted browser input.
 */
import { tokenFor } from './fedizen.server';
import { authorizedOwnerReadBatch, type OwnerReadBatchResult } from './durable-owner-grant.server';

export type NativeAuthorizedBatch<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'disconnected' }
  | { kind: 'authorization-unverified' }
  | { kind: 'unavailable' };

export type NativeOwnerBatchDependencies = {
  /** One owner-keyed read of the process-cached connection (never client input). */
  readGrant: (ownerId: string) => Promise<{ access_token: string } | null>;
  /** One authority check per batch; injection used only by offline tests. */
  authorizedBatch: <T>(
    ownerId: string,
    bearer: string,
    run: () => Promise<T>,
  ) => Promise<OwnerReadBatchResult<T>>;
};

const live: NativeOwnerBatchDependencies = {
  readGrant: async ownerId => tokenFor(ownerId),
  authorizedBatch: authorizedOwnerReadBatch,
};

export async function nativeAuthorizedOwnerBatch<T>(
  ownerId: string,
  read: () => Promise<T>,
  deps: NativeOwnerBatchDependencies = live,
): Promise<NativeAuthorizedBatch<T>> {
  if (!ownerId) return { kind: 'authorization-unverified' };
  let grant: { access_token: string } | null;
  try { grant = await deps.readGrant(ownerId); }
  catch {
    // A failed Atlas authority lookup is NOT a definitive disconnect and
    // must not enter the transient GraphQL-error cache-preservation path.
    return { kind: 'authorization-unverified' };
  }
  if (!grant?.access_token) return { kind: 'disconnected' };
  const checked = await deps.authorizedBatch(ownerId, grant.access_token, read);
  return checked.authorized
    ? { kind: 'ok', value: checked.value }
    : checked.superseded
      // No body returned, but grant intact: do not block native Home for
      // the unchanged OAuth generation. Allow a fresh owner-authorized read.
      ? { kind: 'unavailable' }
      : { kind: 'authorization-unverified' };
}
