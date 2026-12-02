import { assertFedizenSessionIntent } from './fedizen-feed';
import { tokenFor } from './fedizen.server';
import type { OwnerConnection, OwnerReadBatch } from './fedizen-owner-batch-witness.server';
import {
  matchesLinkedFedizenHandle,
  readNativeBonfireMe,
} from './bonfire-private.server';

/**
 * Server-only request authorization. The caller-supplied Atlas user ID is
 * a stale-session/race guard, NEVER the authority to choose another user's
 * stored connection. Only the independently verified Supabase subject can
 * select the per-account token.
 *
 * Optional dependencies are for controlled offline security tests, not
 * browser inputs. No token or secret may be returned from a server function.
 */
type Dependencies = {
  tokenFor: typeof tokenFor;
  readMe: typeof readNativeBonfireMe;
  // Test-only boundary injection. Never derived from a browser argument.
  beginOwnerBatch?: (ownerId: string, grant: OwnerConnection) => Promise<OwnerReadBatch | null>;
};

const live: Dependencies = { tokenFor, readMe: readNativeBonfireMe };

export async function verifiedNativeBonfireConnection(
  expectedAtlasUserId: string,
  authenticatedAtlasUserId: string,
  dependencies: Dependencies = live,
) {
  // This must precede ALL external reads, including DB lookup.
  assertFedizenSessionIntent(expectedAtlasUserId, authenticatedAtlasUserId);

  const connection = await dependencies.tokenFor(authenticatedAtlasUserId);
  if (!connection) return { status: 'disconnected' as const };

  // A previously cached grant may have been disconnected on another Railway
  // worker. The first canonical SQL witness must precede even the private
  // GraphQL identity/Me request, not merely the later feed data.
  const beginOwnerBatch = dependencies.beginOwnerBatch ??
    (await import('./fedizen-owner-batch-witness.server')).beginOwnerReadBatch;
  const ownerBatch = await beginOwnerBatch(authenticatedAtlasUserId, connection);
  if (!ownerBatch) return { status: 'authorization-required' as const };

  const { withOwnerReadDispatch } = await import('./owner-read-dispatch.server');
  // Use the same captured grant for the Me request and subsequent read batches.
  // The closure creates a fresh bounded scope for each invocation, not an
  // authorization decision reusable by another request.
  const read = <T>(perform: () => Promise<T>) =>
    withOwnerReadDispatch(authenticatedAtlasUserId, connection, ownerBatch, perform);
  const identity = await read(() => dependencies.readMe(connection.access_token));
  if (!identity?.user) return { status: 'authorization-required' as const };
  if (!matchesLinkedFedizenHandle(connection.account_handle, identity.user.character?.username)) {
    return { status: 'identity-unverified' as const };
  }
  // A disconnect/reconnect while GraphQL Me is in flight must not authorize
  // downstream private reads based on an earlier identity result.
  if (!(await ownerBatch.mayPublish()))
    return { status: 'authorization-required' as const };
  return {
    status: 'available' as const,
    ownerBatch,
    read,
    accessToken: connection.access_token,
    accountHandle: connection.account_handle,
    /** The grant's scopes, to tell whether it may write. */
    scope: connection.scope,
    identity,
  };
}
