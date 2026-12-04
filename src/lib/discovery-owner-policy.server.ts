/** Shared discovery policy retrieval. Call ONLY inside ownerPersonalRead with
 * its captured grant. No timeline, per-item provider lookup or public cache.
 * The existing REST cache coalesces paginated account reads by owner/grant.
 */
import type { SpotlightModeration } from './spotlight-curation';
import { moderationScope, cachedModeration, isCurrentModeration } from './moderation-cache.server';
import { readSpotlightModeration } from './spotlight-moderation.server';
import { readOwnerNativeModeration, mergeVerifiedOwnerModeration } from './spotlight-native-moderation.server';
import { blockedServersOf, withAtlasServers } from './server-blocks.server';
import { fedizenGet } from './fedizen.server';

type Grant = { access_token: string; account_handle?: string | null };
export type DiscoveryOwnerPolicy = {
  policy: SpotlightModeration;
  isCurrent: () => boolean;
};

export async function readDiscoveryOwnerPolicy(ownerId: string, grant: Grant): Promise<DiscoveryOwnerPolicy | null> {
  const scope = await moderationScope(ownerId, grant.access_token);
  const [rest, native, atlas] = await Promise.all([
    cachedModeration(scope, () => readSpotlightModeration(path =>
      fedizenGet(grant.access_token, path, { requireCompleteModeration: true }))),
    readOwnerNativeModeration(grant.access_token, grant.account_handle ?? ''),
    blockedServersOf(ownerId),
  ]);
  const policy = withAtlasServers(mergeVerifiedOwnerModeration(rest, native), atlas);
  const isCurrent = () => isCurrentModeration(scope, rest);
  return policy && isCurrent() ? { policy, isCurrent } : null;
}
