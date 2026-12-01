/**
 * Compare a freshly fetched COMPLETE first Home page with cards retained from
 * earlier reads. Fedizen's page is the authority for its covered prefix.
 *
 * This is a *detection* mechanism, not a provider policy revision. The next
 * page may push all prior cards outside the first 20: with NO common anchor,
 * clearing old pages is the only safe decision. When an anchor exists, only
 * old cards BEFORE its position can safely be compared for disappearance.
 * Entries beyond the last common anchor are outside the known page window.
 *
 * In particular, an unchanged OAuth bearer, shared account id, or timeline
 * cursor cannot establish that an old post was not muted, blocked or deleted.
 */
export function homeHeadHasMissingEntries<P extends { id: string }>(
  previouslyVisible: readonly P[], currentProviderFirstPage: readonly P[],
): boolean {
  if (!previouslyVisible.length) return false;
  const oldIds = new Set(previouslyVisible.map(p => p.id));
  const nowIds = new Set(currentProviderFirstPage.map(p => p.id));
  let lastKnownId: string | null = null;
  for (const post of currentProviderFirstPage) {
    if (oldIds.has(post.id)) lastKnownId = post.id;
  }
  if (lastKnownId === null) return true;
  const boundary = previouslyVisible.findIndex(p => p.id === lastKnownId);
  // The only thing we can assert is the provider's current ordered head:
  // previous cards before the last shared anchor must still appear there.
  return previouslyVisible.slice(0, boundary + 1).some(post => !nowIds.has(post.id));
}

/**
 * Refresh all *matching* already-visible Home cards from the provider's
 * newest representation. Preserve the current reading order and the existing
 * "N new posts" affordance: newly arrived posts are NOT inserted here.
 * Refresh edits, visibility and counts even if there are no fresh IDs.
 *
 * Call ONLY after homeHeadHasMissingEntries() has declined full revocation.
 */
export function refreshedHomeHead<P extends { id: string }>(
  current: readonly P[], provider: readonly P[],
): P[] {
  const byId = new Map(provider.map(p => [p.id, p]));
  return current.map(old => byId.get(old.id) ?? old);
}

/**
 * A definitive provider denial invalidates all of the owner's local feed
 * representations, even when a concurrent cosmetic query update replaced the
 * first-page object. Query object equality protects successful CONTENT merges,
 * never authorization DENIALS: otherwise an unrelated re-render could preserve
 * revoked cards. A changed owner or cache epoch, however, makes the denial
 * belong to a different authorization generation and must not revoke it.
 */
export function homeDenialRequiresRevocation(
  error: unknown, requestedOwner: string, activeOwner: string | undefined,
  dispatchedEpoch: number, currentEpoch: number,
): boolean {
  // A local DB grant witness that cannot be verified is NOT a provider
  // 401/403. It still requires hiding the previous private owner snapshot;
  // do not mislabel a transient PostgreSQL outage as expired OAuth.
  return (error === 'expired' || error === 'not-connected' || error === 'needs-permission' ||
    error === 'authorization-unverified') &&
    requestedOwner === activeOwner && dispatchedEpoch === currentEpoch;
}
