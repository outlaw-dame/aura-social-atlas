/** Shared discovery policy retrieval. Call ONLY inside ownerPersonalRead with
 * its captured grant. No timeline, per-item provider lookup or public cache.
 * The existing REST cache coalesces paginated account reads by owner/grant.
 */
import type { SpotlightModeration } from './spotlight-curation';
import { moderationScope, cachedModeration, isCurrentModeration, moderationCoolingDown } from './moderation-cache.server';
import { readSpotlightModeration } from './spotlight-moderation.server';
import { readOwnerNativeModeration, mergeVerifiedOwnerModeration } from './spotlight-native-moderation.server';
import { blockedServersOf, withAtlasServers } from './server-blocks.server';
import { fedizenGet } from './fedizen.server';
import { atomicBlocklistEnabled, readAtomicBlocklist } from './atlas-blocklist-snapshot.server';

type Grant = { access_token: string; account_handle?: string | null };
export type DiscoveryOwnerPolicy = {
  policy: SpotlightModeration;
  isCurrent: () => boolean;
};

const flights = new Map<string, Promise<DiscoveryOwnerPolicy | null>>();
const MAX_FLIGHTS = 512;

export async function readDiscoveryOwnerPolicy(ownerId: string, grant: Grant): Promise<DiscoveryOwnerPolicy | null> {
  const scope = await moderationScope(ownerId, grant.access_token);
  const existing = flights.get(scope);
  if (existing) {
    const snapshot = await existing;
    return snapshot?.isCurrent() ? snapshot : null;
  }
  // Coalesce only simultaneous same-grant work, never extend policy TTL.
  // Do not evict active work and start unbounded new requests under load.
  if (flights.size >= MAX_FLIGHTS) return null;
  if (moderationCoolingDown(scope)) return null;
  const task = readPolicy(scope, ownerId, grant).catch(() => null);
  flights.set(scope, task);
  try {
    const snapshot = await task;
    return snapshot?.isCurrent() ? snapshot : null;
  } finally {
    if (flights.get(scope) === task) flights.delete(scope);
  }
}

async function readPolicy(scope: string, ownerId: string, grant: Grant): Promise<DiscoveryOwnerPolicy | null> {
  const atomic = atomicBlocklistEnabled();
  const [rest, native, atlasRead] = await Promise.all([
    cachedModeration(scope, () => readSpotlightModeration(path =>
      fedizenGet(grant.access_token, path, { requireCompleteModeration: true }))),
    readOwnerNativeModeration(grant.access_token, grant.account_handle ?? ''),
    atomic ? readAtomicBlocklist(ownerId) : blockedServersOf(ownerId),
  ]);
  const evidence = atlasRead && !Array.isArray(atlasRead) ? atlasRead : null;
  const atlas = atomic ? evidence ? [...evidence.domains] : null : Array.isArray(atlasRead) ? atlasRead : null;
  const policy = withAtlasServers(mergeVerifiedOwnerModeration(rest, native), atlas);
  const isCurrent = () => isCurrentModeration(scope, rest) && (!atomic || evidence?.isCurrent() === true);
  return policy && isCurrent() ? { policy, isCurrent } : null;
}
