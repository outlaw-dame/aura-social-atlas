/**
 * Verified public-origin account-avatar fallback for Mastodon-compatible
 * servers whose ActivityPub actor requires an authenticated federation fetch.
 * Never fetch avatar bytes or proxy arbitrary images. The lookup is a single
 * small, bounded, unsigned public REST request to the actor's OWN origin;
 * only a response whose canonical `uri` equals that actor may supply an image.
 */
import { isPublicHttpsUrl } from './article-author';
import { safeFetch } from './article-author.server';

type OriginAccount = { uri?: unknown; avatar?: unknown; avatar_static?: unknown };
type FetchAccount = (url: string) => Promise<unknown>;
const TTL_HIT = 30 * 60_000, TTL_MISS = 3 * 60_000, LIMIT = 400;
const cache = new Map<string, { at: number; account: OriginAccount | null }>();
const flights = new Map<string, Promise<OriginAccount | null>>();

/** Restrict public-account lookups to the canonical Mastodon actor convention. */
export function mastodonOriginLookup(actor: string): string | null {
  if (!isPublicHttpsUrl(actor)) return null;
  const url = new URL(actor);
  if (url.search || url.hash || url.port) return null;
  const match = /^\/users\/([A-Za-z0-9_.-]{1,64})\/?$/.exec(url.pathname);
  return match ? `${url.origin}/api/v1/accounts/lookup?acct=${encodeURIComponent(match[1])}` : null;
}

async function fetchOriginAccount(url: string): Promise<unknown> {
  const response = await safeFetch(url, 'application/json');
  if (!response || !/^(application\/json|application\/[^;\s]+\+json)(?:\s*;|$)/i.test(response.type)) return null;
  try { return JSON.parse(response.text); } catch { return null; }
}

function verifiedAccount(raw: unknown, actor: string): OriginAccount | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const a = raw as OriginAccount;
  // The response is from the actor's own public origin, but the username
  // alone is not identity proof. Require canonical ActivityPub actor equality.
  if (a.uri !== actor) return null;
  return {
    uri: a.uri,
    avatar: isPublicHttpsUrl(a.avatar as string) ? a.avatar : undefined,
    avatar_static: isPublicHttpsUrl(a.avatar_static as string) ? a.avatar_static : undefined,
  };
}

/** URL of a verified replacement not equal to the browser-failed source. */
export async function originAccountAvatar(
  actor: string,
  failedUrls?: string | readonly string[],
  fetchAccount: FetchAccount = fetchOriginAccount,
  now = Date.now(),
): Promise<string | null> {
  const lookup = mastodonOriginLookup(actor);
  if (!lookup) return null;
  const cached = cache.get(actor);
  let account: OriginAccount | null;
  if (cached && now - cached.at < (cached.account ? TTL_HIT : TTL_MISS)) account = cached.account;
  else {
    let flight = flights.get(actor);
    if (!flight) {
      flight = fetchAccount(lookup).then(raw => verifiedAccount(raw, actor)).catch(() => null);
      flights.set(actor, flight);
    }
    try { account = await flight; }
    finally {
      if (flights.get(actor) === flight) flights.delete(actor);
    }
    if (cache.size >= LIMIT) cache.delete(cache.keys().next().value as string);
    cache.set(actor, { at: now, account });
  }
  const rejected = new Set(typeof failedUrls === 'string' ? [failedUrls] : failedUrls ?? []);
  // An animated avatar may be inaccessible or unsupported by the browser;
  // static is a valid same-account alternative, not an arbitrary third-party
  // image. Preserve public HTTPS-only validation on both returned URLs.
  for (const candidate of [account?.avatar_static, account?.avatar]) {
    if (typeof candidate === 'string' && !rejected.has(candidate) && isPublicHttpsUrl(candidate)) return candidate;
  }
  return null;
}

export function _clearOriginAvatarForTests() { cache.clear(); flights.clear(); }
