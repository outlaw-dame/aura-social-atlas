/**
 * Provider-certified older Home page adapter. Capability intentionally OFF.
 *
 * NOT a new public server function or fallback to an Atlas shadow social
 * index. Only a trusted, authenticated internal caller may provide ownerId.
 * Requires an operator-confirmed deployed Fedizen flavor contract (#344);
 * never query an unknown GraphQL field on production by default.
 *
 * This returns *metadata authorization* only, never old cached post bodies.
 */
import {
  decideProviderHomeWindow, storedWindowSchema,
  type ProviderWindowDecision, type StoredProviderWindow,
} from './fedizen-window-revision';
import { durableOwnerGrantWitnessEnabled, captureOwnerGrantWitness, isCurrentOwnerGrantWitness } from './durable-owner-grant.server';

const OPERATION = `query AtlasViewerHomeWindow($after:String,$ifRevision:String!,$ifWindow:String!){
  viewerHomeWindow(after:$after,ifRevision:$ifRevision,ifWindow:$ifWindow){
    status complete feed scope viewerHandle validatedWindow revision unchanged
  }
}`;

/** Provisional contract is unavailable until Fedizen operator verifies it. */
export function providerWindowRevisionEnabled(): boolean {
  return typeof process !== 'undefined' &&
    process.env['ATLAS_FEDIZEN_WINDOW_REVISIONS'] === 'verified' &&
    durableOwnerGrantWitnessEnabled();
}

export async function validateFedizenOwnerHomeWindow(
  ownerId: string, candidate: StoredProviderWindow,
): Promise<ProviderWindowDecision> {
  // An absent/malformed candidate is never a reason to access Fedizen.
  if (!providerWindowRevisionEnabled()) return { kind: 'unavailable' };
  const parsed = storedWindowSchema.safeParse(candidate);
  if (!parsed.success || parsed.data.atlasOwnerId !== ownerId) return { kind: 'denied' };

  try {
    const { tokenFor } = await import('./fedizen.server');
    const connection = await tokenFor(ownerId);
    if (!connection?.access_token || !connection.account_handle) return { kind: 'denied' };
    if (connection.account_handle.replace(/^@/, '').toLowerCase() !==
        parsed.data.providerHandle.replace(/^@/, '').toLowerCase()) return { kind: 'denied' };

    const witness = await captureOwnerGrantWitness(ownerId, connection.access_token);
    if (!witness || witness.mode !== 'verified' ||
        witness.generation !== parsed.data.grantGeneration) return { kind: 'unavailable' };

    // This transport already applies the shared GraphQL request budget,
    // bounded retry/backoff for safe queries, and provider 429 cooldowns.
    // No arbitrary URL is accepted: the endpoint and document are static.
    const { requestBonfireGraphQL } = await import('./bonfire-graphql.server');
    const raw = await requestBonfireGraphQL({
      document: OPERATION,
      operation: 'query',
      accessToken: connection.access_token,
      variables: {
        after: parsed.data.after,
        ifRevision: parsed.data.revision,
        ifWindow: parsed.data.validatedWindow,
      },
      validate: (data: unknown) => data,
    });
    // Another Railway worker can rotate/disconnect while GraphQL is in
    // flight. No old-provider acknowledgment may escape that new DB grant.
    if (!(await isCurrentOwnerGrantWitness(witness))) return { kind: 'unavailable' };
    return decideProviderHomeWindow(raw, parsed.data);
  } catch {
    // Network, missing field, GraphQL partial data, bad schema, DB timeout
    // or rate refusal never authorizes a persisted older-page body.
    return { kind: 'unavailable' };
  }
}
