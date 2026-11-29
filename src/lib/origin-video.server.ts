/**
 * Fetch a small, bounded number of PUBLIC federated video objects from their
 * own origin when Bonfire's Mastodon-compatible status left video metadata out.
 * Never fetch private/unlisted statuses or media bytes; unsigned remote reads
 * are DNS/redirect/size guarded by safeFetch. No viewer token ever leaves Fedizen.
 */
import type { FedizenPost } from './fedizen-feed';
import type { FediVideo } from './fedi-video';
import { peertubeVideoId, videoFromNote, videoFromObject } from './fedi-video';
import { isPublicHttpsUrl, normalizeHost } from './article-author';
import { safeFetch } from './article-author.server';

export type OriginVideo = { video: FediVideo; sensitive: boolean; authors: string[] };
type OriginResponse = { url: string; type: string; text: string };
type Reader = (url: string) => Promise<OriginResponse | null>;
const AP_ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"';
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const LIMIT = 350, POSITIVE_TTL = 20 * 60_000, NEGATIVE_TTL = 2 * 60_000;
const cache = new Map<string, { at: number; result: OriginVideo | null }>();
const flights = new Map<string, Promise<OriginVideo | null>>();
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : v == null ? [] : [v];
const refs = (v: unknown) => list(v).flatMap(item =>
  typeof item === 'string' ? [item] : isObj(item) && typeof item.id === 'string' ? [item.id] : []);

export function mayResolveOriginVideo(p: FedizenPost): boolean {
  if (p.video || p.visibility !== 'public' || !isPublicHttpsUrl(p.uri) || !isPublicHttpsUrl(p.actor)) return false;
  const url = new URL(p.uri);
  const path = url.pathname;
  // PeerTube's Video ID, or Loops' published Note (not any random Note or
  // a user-supplied video-looking link in unrelated post text).
  return !!peertubeVideoId(p.uri) ||
    /^\/ap\/users\/[^/]{1,96}\/video\/[^/]{1,96}\/?$/.test(path);
}

async function publicActorObject(url: string): Promise<OriginResponse | null> {
  return safeFetch(url, AP_ACCEPT);
}

export function parsePublicOriginVideo(
  requested: string,
  source: OriginResponse | null,
): OriginVideo | null {
  if (!isPublicHttpsUrl(requested) || !source || !isPublicHttpsUrl(source.url) ||
    normalizeHost(new URL(source.url).hostname) !== normalizeHost(new URL(requested).hostname) ||
    !/(?:^|\/)(?:activity\+json|ld\+json|[\w.-]+\+json)(?:\s*;|$)/i.test(source.type)) return null;
  let obj: unknown;
  try { obj = JSON.parse(source.text); } catch { return null; }
  if (!isObj(obj) || obj.id !== requested) return null;
  if (![...refs(obj.to), ...refs(obj.cc)].includes(PUBLIC)) return null;
  const authors = refs(obj.attributedTo).filter(isPublicHttpsUrl).slice(0, 8);
  if (!authors.length) return null;
  const video = videoFromObject(obj) ?? videoFromNote(obj);
  if (!video) return null;
  return { video, sensitive: obj.sensitive === true || (typeof obj.summary === 'string' && !!obj.summary.trim()), authors };
}

export async function originVideoOf(
  p: FedizenPost,
  reader: Reader = publicActorObject,
  now = Date.now(),
): Promise<OriginVideo | null> {
  if (!mayResolveOriginVideo(p)) return null;
  const url = p.uri!;
  const hit = cache.get(url);
  let found: OriginVideo | null;
  if (hit && now - hit.at < (hit.result ? POSITIVE_TTL : NEGATIVE_TTL)) found = hit.result;
  else {
    let flight = flights.get(url);
    if (!flight) {
      flight = reader(url).then(source => parsePublicOriginVideo(url, source)).catch(() => null);
      flights.set(url, flight);
    }
    try { found = await flight; } finally { if (flights.get(url) === flight) flights.delete(url); }
    if (cache.size >= LIMIT) cache.delete(cache.keys().next().value as string);
    cache.set(url, { at: now, result: found });
  }
  // Same object may appear via boosts or different feeds. Authorization and
  // attribution must be checked against EACH status, never inferred from the
  // cache key alone.
  return found && found.authors.includes(p.actor!) ? found : null;
}

/** Up to four public video origins/page, at most three concurrent reads.
 * Slow responses can populate the shared public cache for the next feed load,
 * but must not keep the current page waiting beyond the existing budget. */
export async function originVideosFor(
  posts: FedizenPost[],
  budgetMs = 1250,
  reader: Reader = publicActorObject,
): Promise<Map<string, OriginVideo>> {
  const candidates = [...new Map(posts.filter(mayResolveOriginVideo).map(p => [p.uri!, p])).values()].slice(0, 4);
  const found = new Map<string, OriginVideo>();
  if (!candidates.length) return found;
  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      const p = candidates[next++];
      const result = await originVideoOf(p, reader).catch(() => null);
      if (result) found.set(p.uri!, result);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(3, candidates.length) }, worker)),
      new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, budgetMs)); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
  return new Map(found);
}

export function _clearOriginVideoForTests(): void { cache.clear(); flights.clear(); }
