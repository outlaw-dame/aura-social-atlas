/**
 * Server-authoritative Local conditional response pilot.
 *
 * A digest submitted by the browser is merely a hint. The authenticated
 * Atlas server must first fetch a complete CURRENT provider response and
 * verify the CURRENT database grant (before and after the fetch). Only
 * byte-equivalent public-only first pages can be acknowledged as unchanged.
 *
 * No HTTP 304 is returned here: TanStack server functions transport a typed
 * envelope. This does NOT save upstream Fedizen reads, prove remote
 * moderation/deletion revision, or authorize an offline cached result.
 */
import { cacheableFeedSnapshot } from './device-feed-cache';

export const LOCAL_SYNC_VERSION = 'atlas-local-page-v1';
export const LOCAL_SYNC_DIGEST_RE = /^[0-9a-f]{64}$/;
export type LocalPage<P> = { posts: P[]; next?: string; error?: unknown; kept?: unknown };

function canonicalLocalPage<P>(page: LocalPage<P>): string | null {
  const { kept: _localRestorationMarker, ...providerPage } = page;
  if (!cacheableFeedSnapshot('local', providerPage)) return null;
  if (page.next !== undefined &&
      (typeof page.next !== 'string' || page.next.length > 2048)) return null;
  // Exact complete normalized Local response; ignore *only* the local
  // transport's 'kept' marker, which is not part of a provider page.
  // No timestamp, owner, browser UI state, or local ranking is trusted.
  const normalized = {
    posts: page.posts,
    ...(page.next === undefined ? {} : { next: page.next }),
  };
  try { return LOCAL_SYNC_VERSION + '\n' + JSON.stringify(normalized); }
  catch { return null; }
}

/** null => a full fresh server response is always required. */
export async function localPageDigest<P>(page: LocalPage<P>): Promise<string | null> {
  const canonical = canonicalLocalPage(page);
  if (!canonical || !globalThis.crypto?.subtle) return null;
  try {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
    return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
}

/**
 * A server may acknowledge a match ONLY after independently comparing
 * current normalized feed bytes and a nonempty database grant generation
 * witnessed both before and after fetching from Fedizen.
 */
export async function mayReuseFreshLocal<P>(params: {
  page: LocalPage<P>;
  claimedDigest: string;
  claimedGeneration: string;
  generationBefore: string | null;
  generationAfter: string | null;
  /** Whether the current owner grant's bearer matches this request's bearer
   * at BOTH DB read boundaries, and neither was retired or being replaced. */
  grantBoundBefore: boolean;
  grantBoundAfter: boolean;
  fullProviderAnswer: boolean;
}): Promise<boolean> {
  if (!params.fullProviderAnswer || !params.grantBoundBefore || !params.grantBoundAfter ||
      !params.generationBefore || params.claimedGeneration !== params.generationBefore ||
      params.generationAfter !== params.generationBefore ||
      !LOCAL_SYNC_DIGEST_RE.test(params.claimedDigest)) return false;
  return (await localPageDigest(params.page)) === params.claimedDigest;
}
