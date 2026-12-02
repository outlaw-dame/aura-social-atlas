import type { FedizenHome } from './fedizen.functions';
import type { NativeBonfireSnapshot } from './bonfire-private.functions';
import { boostFields, type FedizenPost } from './fedizen-feed';
import { isPublicHttpsUrl } from './article-author';

/**
 * The old REST timeline remains the fallback until a server-gated, identity
 * verified Bonfire-native read actually succeeds. No demo content or locally
 * inferred notification categories are introduced.
 */
export function selectBonfireHome(
  rest: FedizenHome,
  native?: NativeBonfireSnapshot,
) {
  const validNative = rest.connected && !rest.error && rest.nativeReadEnabled === true && native?.status === 'available' &&
    native.restAccountHandle !== null &&
    native.restAccountHandle === rest.accountHandle;
  if (validNative) {
    return {
      source: 'native' as const,
      posts: native.posts,
      // Activity stays the REST notifications Home already read: GraphQL notifications carry only a verb and a name,
      // without the faces, post links and wording the column shows.
      notices: rest.notices,
      profile: native.identity?.user ?? null,
      hasNextPage: native.homeHasNextPage,
      endCursor: native.homeEndCursor,
    };
  }
  return {
    source: 'rest' as const,
    posts: rest.posts,
    notices: rest.notices,
    profile: null,
    hasNextPage: false,
    endCursor: null,
  };
}

/** No native network call unless the server has explicitly enabled the
 * rollout gate for a connected, authenticated session. */
export function shouldRequestNativeBonfireHome(
  signedIn: boolean,
  rest: FedizenHome | undefined,
): boolean {
  return signedIn && rest?.connected === true && rest.nativeReadEnabled === true &&
    !rest.error;
}

/**
 * Combine only server-verified pages for the same authenticated Fedizen user.
 * Avoid duplicate posts at page boundaries, and fail closed if the linked
 * account or Bonfire identity changes mid-pagination.
 *
 * Never infer authorization from the cursor or a matching display name.
 */
export function mergeNativeBonfirePages(
  rest: FedizenHome,
  pages: readonly NativeBonfireSnapshot[] | undefined,
): NativeBonfireSnapshot | undefined {
  if (!pages?.length) return undefined;
  const first = pages[0];
  if (!first || first.status !== 'available') return first;
  if (!first.identity?.user?.id || first.restAccountHandle === null ||
    !rest.connected || !!rest.error || rest.nativeReadEnabled !== true || first.restAccountHandle !== rest.accountHandle) {
    return undefined;
  }
  // A Create and a Boost have different Activity IDs but can refer to the
  // same original post, including across page boundaries. Use only verified
  // provider status IDs or canonical ActivityPub object URIs to coalesce
  // them, never identical text or a common external link URL.
  const at = new Map<string, number>();
  const combined: NativeBonfireSnapshot['posts'] = [];
  for (const page of pages) {
    if (page.status !== 'available' ||
      page.restAccountHandle !== first.restAccountHandle ||
      page.identity?.user?.id !== first.identity.user.id) {
      return undefined;
    }
    for (const post of page.posts) {
      const keys = [
        ...(post.statusId ? [`status:${post.statusId}`] : []),
        ...(post.statusRef ? [`status:${post.statusRef}`] : []),
        ...(isPublicHttpsUrl(post.uri) ? [`uri:${post.uri}`] : []),
      ];
      if (!keys.length) keys.push(`activity:${post.id}`);
      const idx = keys.map(k => at.get(k)).find((i): i is number => i !== undefined);
      if (idx !== undefined) {
        const previous = combined[idx];
        // A later page may have the successfully hydrated REST status after an
        // earlier GraphQL-only statusRef. Keep its richer verified content and
        // action state, but NEVER change the original Activity ID (scroll
        // anchor) or attribution of the first boost/relay the reader saw.
        if (!previous.statusId && post.statusId) {
          // The later REST status may represent a DIFFERENT activity: a relay
          // boost, a person's boost or the original Create. Its attribution is
          // not evidence about the FIRST activity. Explicitly discard all
          // three fields, including their absence, before restoring the first
          // activity's provenance. Otherwise a late relay can mask a person's
          // original boost in BoostedBy (which prioritizes relayed).
          const { boostedBy: _newBoostedBy, booster: _newBooster, relayed: _newRelayed, ...details } = post;
          combined[idx] = {
            ...details,
            id: previous.id,
            ...(previous.boostedBy !== undefined ? { boostedBy: previous.boostedBy } : {}),
            ...(previous.booster !== undefined ? { booster: previous.booster } : {}),
            ...(previous.relayed !== undefined ? { relayed: previous.relayed } : {}),
          };
        }
        for (const key of keys) if (!at.has(key)) at.set(key, idx);
        continue;
      }
      const next = combined.length;
      combined.push(post);
      for (const key of keys) at.set(key, next);
    }
  }
  const last = pages[pages.length - 1];
  return {
    ...first,
    posts: combined,
    homeEndCursor: last.homeEndCursor,
    homeHasNextPage: last.homeHasNextPage,
  };
}

/**
 * The old 10-page guard truncated Home after ~200 activities even when Bonfire
 * returned another cursor. Allow a bounded 800-activity reading window instead,
 * while still stopping repeated cursors, exhausted pages and account mismatches.
 * This is a client memory guard, not a claim that the provider has no older posts.
 */
export function nextNativeHomeCursor(
  pages: readonly NativeBonfireSnapshot[],
  usedCursors: readonly (string | null)[],
): string | undefined {
  if (pages.length === 0 || pages.length >= 40) return undefined;
  const first = pages[0];
  const last = pages[pages.length - 1];
  if (first?.status !== 'available' || !first.identity?.user?.id ||
    last?.status !== 'available' ||
    last.restAccountHandle !== first.restAccountHandle ||
    last.identity?.user?.id !== first.identity.user.id ||
    !last.homeHasNextPage || !last.homeEndCursor ||
    usedCursors.includes(last.homeEndCursor)) return undefined;
  return last.homeEndCursor;
}

/**
 * A server-verified denial during pagination supersedes previously cached
 * rollout readiness. Transient transport/GraphQL failures do not revoke the
 * existing REST connection or erase earlier valid pages.
 *
 * The caller must write the returned status to the same account-scoped REST
 * query that owns nativeReadEnabled, before presenting any cached native page.
 */
export function reconcileNativeContinuationStatus(
  rest: FedizenHome | undefined,
  status: NativeBonfireSnapshot['status'],
): FedizenHome | undefined {
  if (!rest) return rest;
  if (status === 'disconnected') {
    return {
      connected: false,
      accountHandle: null,
      nativeReadEnabled: false,
      posts: [],
      notices: [],
    };
  }
  if (status === 'disabled' || status === 'authorization-required' ||
    status === 'identity-unverified') {
    return { ...rest, nativeReadEnabled: false };
  }
  return rest;
}

/**
 * Home opens on the copy saved on this device and doesn't re-read it (useFedizen), so the server's current
 * native-read switch and connection state are checked separately (getFedizenStatus). A changed switch updates only
 * that field, so posts on screen stay put; a connection the server no longer has means Home must be read again.
 * A different linked account also re-reads, since the cached posts belong to it.
 */
export function reconcileCachedHome(
  cached: FedizenHome | undefined,
  status: { connected: boolean; handle: string | null; nativeReadEnabled?: boolean } | undefined,
): { refetch: boolean; patch?: Pick<FedizenHome, 'nativeReadEnabled'> } {
  if (!cached || !status) return { refetch: false };
  if (cached.connected !== status.connected) return { refetch: true };
  if (!status.connected) return { refetch: false };
  if (status.handle !== null && cached.accountHandle !== null && status.handle !== cached.accountHandle) return { refetch: true };
  const enabled = status.nativeReadEnabled === true;
  return (cached.nativeReadEnabled === true) === enabled ? { refetch: false } : { refetch: false, patch: { nativeReadEnabled: enabled } };
}

/** Query keys bind a REST-hydrated native card to BOTH currently loaded
 * provider responses. Prior status bodies must never be silently reused
 * when Home or native pages are re-read for the same Atlas owner (#344).
 * These per-query data update COUNTERS are local refresh generations, NOT
 * Fedizen authorization revisions; they do not certify content while a page
 * remains mounted.
 * Keep refs separate (joining with commas admits ambiguous combinations).
 */
export function nativeDetailsQueryKey(
  ownerId: string | undefined,
  homeGeneration: number,
  nativeGeneration: number,
  refs: readonly string[],
) {
  return ['bonfire-native-details', ownerId, homeGeneration, nativeGeneration, ...refs] as const;
}

/**
 * Native Home with the details read after the first load (getNativeHomeDetails) in place of the GraphQL-only cards
 * they belong to. A card keeps its GraphQL id and booster; one still unread stays as it is.
 */
export function withNativeDetails(
  native: NativeBonfireSnapshot | undefined,
  details: Readonly<Record<string, FedizenPost>> | undefined,
  deniedStatusIds: readonly string[] = [],
): NativeBonfireSnapshot | undefined {
  if (!native || native.status !== 'available' || (!details && !deniedStatusIds.length)) return native;
  const denied = new Set(deniedStatusIds);
  let changed = false;
  const posts = native.posts.flatMap(p => {
    if ((p.statusRef && denied.has(p.statusRef)) || (p.statusId && denied.has(p.statusId))) {
      changed = true;
      return [];
    }
    const rest = p.statusRef ? details?.[p.statusRef] : undefined;
    if (!rest) return [p];
    changed = true;
    const { statusRef: _drop, ...card } = rest;
    return [{
      ...card,
      id: p.id,
      ...(p.relayed ? { relayed: p.relayed } : boostFields(p.booster, p.boostedBy)),
    }];
  });
  return changed ? { ...native, posts } : native;
}

/** Status ids of native Home cards still waiting for their details, at most 20, in feed order. */
export function nativeCardsToRead(native: NativeBonfireSnapshot | undefined): string[] {
  if (!native || native.status !== 'available') return [];
  // GraphQL-only cards, and cards read together in one GraphQL request (they have a statusId already, so their actions
  // work, but no link card or audience): both still want their full REST details. Unread ones first.
  const refs = native.posts.flatMap(p => (p.statusRef ? [{ ref: p.statusRef, partial: !!p.statusId }] : []));
  return [...new Set([...refs.filter(r => !r.partial), ...refs.filter(r => r.partial)].map(r => r.ref))].slice(0, 20);
}

/**
 * Which posts on the newest native page are new to the reader: those above the first one already shown. When none of
 * the newest page is shown yet, everything on it is new and there may be more between (gap). Nothing is new before
 * the reader has a feed.
 */
export function nativeNewPosts(latest: readonly FedizenPost[], shown: readonly FedizenPost[]): { fresh: FedizenPost[]; gap: boolean } {
  if (!shown.length) return { fresh: [], gap: false };
  const known = new Set(shown.map(p => p.id));
  const at = latest.findIndex(p => known.has(p.id));
  if (at === -1) return { fresh: [...latest], gap: latest.length > 0 };
  return { fresh: latest.slice(0, at), gap: false };
}
