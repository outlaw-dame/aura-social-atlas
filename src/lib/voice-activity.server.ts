/**
 * PUBLIC-only recency verification for Voices to Know.
 *
 * No auth token, remote proxy, general-purpose URL fetch endpoint, or private
 * feed access. The caller must select handles from Atlas's own public
 * candidate catalog (enforced by the server function). All HTTP uses
 * safeFetch: HTTPS, validated DNS, redirect and body caps, no cookies.
 *
 * Prefer origin's public Mastodon API for compatible accounts, else the
 * canonical actor's public ActivityPub outbox (verified by WebFinger).
 * Boosts, private, unlisted and wrongly-attributed posts do not establish
 * eligibility. Unknown/unreachable servers fail closed.
 */
import { isPublicHttpsUrl } from './article-author';
import { dohLookup, fetchActor, safeFetch, type Lookup } from './article-author.server';
import { webfingerActor } from './fedi-profile.server';
import { isVideoChannel } from './fedi-profile';
import { isRecentVoiceActivity, type VoiceActivityEvidence } from './voice-recency';
import { allVoices } from './voices.server';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
type ObjectMap = Record<string, unknown>;
const object = (v: unknown): v is ObjectMap => !!v && typeof v === 'object' && !Array.isArray(v);
const asString = (v: unknown): string | null => typeof v === 'string' && v.length <= 2048 ? v : null;
const AP = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"';
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const MAX_ACTIVE = 1200;
const MAX_PARALLEL = 8;
const MAX_WAITING = 40;
const MAX_BULK = 12;

function parsedHandle(handle: string): { user: string; host: string; key: string } | null {
  const match = /^@?([a-z0-9_.-]{1,64})@([a-z0-9.-]{3,253})$/i.exec(handle);
  if (!match) return null;
  const user = match[1]!, host = match[2]!.toLowerCase();
  if (!isPublicHttpsUrl(`https://${host}/`)) return null;
  return { user, host, key: `${user.toLowerCase()}@${host}` };
}
const sameHost = (url: unknown, host: string) => {
  if (typeof url !== 'string' || !isPublicHttpsUrl(url)) return false;
  try { return new URL(url).host.toLowerCase() === host.toLowerCase(); } catch { return false; }
};
const linksTo = (value: unknown, ref: string): boolean => Array.isArray(value)
  ? value.some(v => linksTo(v, ref))
  : value === ref || (object(value) && value.id === ref);
// Public in cc is unlisted addressing; only primary 'to' Public qualifies.
const publicAudience = (value: ObjectMap) => linksTo(value.to, PUBLIC);
const validDate = (value: unknown, now: number) => {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(value)) return null;
  const stamp = Date.parse(value);
  if (!Number.isFinite(stamp) || stamp > now + 5 * 60_000 || stamp < 0) return null;
  return new Date(stamp).toISOString();
};
const newest = (a: string | null, b: string | null) => !a || (b && Date.parse(b) > Date.parse(a)) ? b : a;

export function recentMastodonPublicDate(
  account: unknown, statuses: unknown, user: string, host: string, now = Date.now(),
): string | null {
  if (!object(account) || !Array.isArray(statuses) || typeof account.id !== 'string' ||
    !/^[a-z0-9_-]{1,96}$/i.test(account.id) ||
    asString(account.username)?.toLowerCase() !== user.toLowerCase() ||
    asString(account.acct)?.toLowerCase() !== user.toLowerCase() ||
    account.locked === true || account.suspended === true ||
    (!sameHost(account.uri, host) && !sameHost(account.url, host))) return null;
  let latest: string | null = null;
  for (const status of statuses.slice(0, 20)) {
    if (!object(status) || status.visibility !== 'public' ||
      (status.reblog != null && status.reblog !== false) ||
      !object(status.account) || status.account.id !== account.id) continue;
    // The own-origin server must not vouch for somebody else's status.
    if (status.uri != null && !sameHost(status.uri, host)) continue;
    if (status.url != null && !sameHost(status.url, host)) continue;
    latest = newest(latest, validDate(status.created_at, now));
  }
  return latest;
}

/** Only a same-actor public Create (or a PeerTube channel's own Video Announce) proves authorship. */
export function recentOutboxPublicDate(page: unknown, actorId: string, now = Date.now(), allowVideoAnnounce = false): string | null {
  if (!object(page) || !isPublicHttpsUrl(actorId)) return null;
  const records = Array.isArray(page.orderedItems) ? page.orderedItems : Array.isArray(page.items) ? page.items : [];
  let latest: string | null = null;
  for (const item of records.slice(0, 20)) {
    if (!object(item) || !linksTo(item.actor, actorId) ||
      !publicAudience(item) || !object(item.object)) continue;
    const create = linksTo(item.type, 'Create');
    const videoAnnounce = allowVideoAnnounce && linksTo(item.type, 'Announce') &&
      linksTo(item.object.type, 'Video');
    if (!create && !videoAnnounce) continue;
    const post = item.object;
    // A dated object must be an authored public contribution, not merely
    // an arbitrary attributed ActivityStreams object such as Like/Follow.
    const publishable = ['Note', 'Article', 'Video', 'Audio', 'Document', 'Question', 'Page', 'PodcastEpisode', 'Event'];
    if (!publishable.some(kind => linksTo(post.type, kind)) ||
      !sameHost(post.id, new URL(actorId).host) ||
      !linksTo(post.attributedTo, actorId) || !publicAudience(post)) continue;
    latest = newest(latest, validDate(post.published ?? item.published, now));
  }
  return latest;
}

async function getJson(url: string, accept: string, f: FetchLike, dns: Lookup): Promise<unknown> {
  const res = await safeFetch(url, accept, f, dns);
  if (!res?.type.includes('json')) return null;
  try { return JSON.parse(res.text); } catch { return null; }
}

async function mastodonRecent(handle: { user: string; host: string }, f: FetchLike, dns: Lookup, now: number) {
  const account = await getJson(
    `https://${handle.host}/api/v1/accounts/lookup?acct=${encodeURIComponent(handle.user)}`,
    'application/json', f, dns,
  );
  if (!object(account) || typeof account.id !== 'string' ||
    !/^[a-z0-9_-]{1,96}$/i.test(account.id) ||
    asString(account.username)?.toLowerCase() !== handle.user.toLowerCase() ||
    asString(account.acct)?.toLowerCase() !== handle.user.toLowerCase() ||
    account.locked === true || account.suspended === true ||
    (!sameHost(account.uri, handle.host) && !sameHost(account.url, handle.host))) return { known: false as const, date: null };
  const statuses = await getJson(
    `https://${handle.host}/api/v1/accounts/${encodeURIComponent(account.id)}/statuses?limit=20&exclude_reblogs=true`,
    'application/json', f, dns,
  );
  if (!Array.isArray(statuses)) return { known: false as const, date: null };
  const date = recentMastodonPublicDate(account, statuses, handle.user, handle.host, now);
  // A profile URL is not necessarily an ActivityPub actor ID. Keep recency
  // distinct from canonical identity; never fabricate an ID from a handle.
  const actorId = sameHost(account.uri, handle.host) ? asString(account.uri) : null;
  return { known: true as const, date, actorId };
}

async function outboxRecent(fullHandle: string, f: FetchLike, dns: Lookup, now: number): Promise<VoiceActivityEvidence | null> {
  const id = await webfingerActor(fullHandle, f, dns).catch(() => null);
  if (!id || !isPublicHttpsUrl(id)) return null;
  const actor = await fetchActor(id, f, dns).catch(() => null);
  if (!actor || actor.id !== id || actor.manuallyApprovesFollowers === true ||
    actor.discoverable === false) return null;
  const host = new URL(id).host;
  const link = typeof actor.outbox === 'string' ? actor.outbox
    : object(actor.outbox) ? asString(actor.outbox.id) : null;
  if (!sameHost(link, host)) return null;
  const collection = await getJson(link!, AP, f, dns);
  if (!object(collection)) return null;
  let page: unknown = Array.isArray(collection.orderedItems) || Array.isArray(collection.items)
    ? collection : collection.first;
  if (typeof page === 'string') {
    page = sameHost(page, host) ? await getJson(page, AP, f, dns) : null;
  }
  if (!object(page)) return null;
  // PeerTube channels announce videos from their own origin; this is a
  // publication by the channel only when the fetched Video itself credits
  // that same channel and both levels are addressed to Public. Ordinary
  // boosts are never recency proof, even when the announcement is public.
  const channel = isVideoChannel(actor);
  const items = Array.isArray(page.orderedItems) ? page.orderedItems : Array.isArray(page.items) ? page.items : [];
  const mutable = items.slice(0, 20).map((v: unknown) => object(v) ? { ...v } : v);
  let references = 0;
  for (const item of mutable) {
    if (!object(item) || !linksTo(item.actor, id) ||
      !(linksTo(item.type, 'Create') || (channel && linksTo(item.type, 'Announce'))) ||
      !publicAudience(item) || typeof item.object !== 'string' ||
      !sameHost(item.object, host) || references++ >= 2) continue;
    const obj = await getJson(item.object, AP, f, dns);
    if (object(obj) && obj.id === item.object) item.object = obj;
  }
  const date = recentOutboxPublicDate({ orderedItems: mutable }, id, now, channel);
  return date ? { date, actorId: id } : null;
}

/** One public account; null means stale, undiscoverable or unverified. */
export async function checkVoiceActivityEvidence(
  handle: string, f: FetchLike = fetch, dns: Lookup = dohLookup, now = Date.now(),
  preferActivityPub = false,
): Promise<VoiceActivityEvidence | null> {
  const parsed = parsedHandle(handle);
  if (!parsed) return null;
  try {
    // Ghost, Owncast, Loops and PeerTube publish ActivityPub actors, not
    // necessarily a Mastodon API; skip a guaranteed wasted origin probe.
    if (preferActivityPub) return await outboxRecent(parsed.key, f, dns, now);
    const mastodon = await mastodonRecent(parsed, f, dns, now);
    if (mastodon.known) return mastodon.date ? { date: mastodon.date, actorId: mastodon.actorId } : null;
    return await outboxRecent(parsed.key, f, dns, now);
  } catch { return null; }
}

/** Compatibility for existing date-only consumers and tests; same origin work. */
export async function checkVoiceActivity(
  handle: string, f: FetchLike = fetch, dns: Lookup = dohLookup, now = Date.now(),
  preferActivityPub = false,
): Promise<string | null> {
  return (await checkVoiceActivityEvidence(handle, f, dns, now, preferActivityPub))?.date ?? null;
}

type Entry = { at: number; evidence: VoiceActivityEvidence | null };
const cache = new Map<string, Entry>();
const flights = new Map<string, Promise<VoiceActivityEvidence | null>>();
const waiters: (() => void)[] = [];
let active = 0;

/**
 * A released permit belongs to the oldest queued request immediately,
 * not after that request resumes on the next microtask. Decrementing
 * active before waking it lets an arriving request steal the same slot,
 * briefly exceeding MAX_PARALLEL during directory refresh bursts.
 *
 * The permit is passed directly to the waiter; only an empty wait queue
 * releases it to new callers. This also keeps the waiting bound exact.
 */
export async function limitedVoiceActivity<T>(fn: () => Promise<T>): Promise<T | undefined> {
  if (active >= MAX_PARALLEL) {
    if (waiters.length >= MAX_WAITING) return undefined;
    await new Promise<void>(resolve => waiters.push(resolve));
    // The prior owner transferred its permit to this waiter.
  } else {
    active++;
  }
  try { return await fn(); } finally {
    const next = waiters.shift();
    if (next) next();
    else active--;
  }
}
async function cachedActivity(handle: string, network: string): Promise<VoiceActivityEvidence | null> {
  const now = Date.now();
  const previous = cache.get(handle);
  const ttl = previous && isRecentVoiceActivity(previous.evidence?.date, now) ? 3 * 60 * 60_000
    : previous?.evidence?.date ? 30 * 60_000 : 10 * 60_000;
  if (previous && now - previous.at < ttl) return previous.evidence;
  const flight = flights.get(handle);
  if (flight) return flight;
  const preferActivityPub = ['Ghost', 'Owncast', 'Loops', 'PeerTube', 'Castopod'].includes(network);
  const task = limitedVoiceActivity(() => checkVoiceActivityEvidence(handle, fetch, dohLookup, Date.now(), preferActivityPub)).then(evidence => {
    // Queue overload is unknown, not a negative result to cache for 10min.
    if (evidence === undefined) return null;
    if (cache.size >= MAX_ACTIVE) cache.delete(cache.keys().next().value!);
    cache.set(handle, { at: Date.now(), evidence });
    return evidence;
  }).finally(() => flights.delete(handle));
  flights.set(handle, task);
  return task;
}

/**
 * A PUBLIC, read-only lookup only for handles Atlas already vetted as
 * directory candidates, not an arbitrary URL or handle fetch service.
 * No user identifiers or OAuth grants are accepted or stored.
 */
export async function activityEvidenceForCandidates(handles: readonly string[]): Promise<Record<string, VoiceActivityEvidence | null>> {
  if (handles.length > MAX_BULK) return {};
  const candidates = new Map((await allVoices()).voices.map(v =>
    [v.handle.replace(/^@/, '').toLowerCase(), v.network] as const));
  const selected = [...new Set(handles.map(h => h.replace(/^@/, '').toLowerCase()))]
    .filter(h => parsedHandle(h) && candidates.has(h));
  const pairs = await Promise.all(selected.map(async handle =>
    [handle, await cachedActivity(handle, candidates.get(handle)!)] as const));
  return Object.fromEntries(pairs);
}

/** Only tests may reset this public, non-user cache. */
export function _clearVoiceActivityCache() { cache.clear(); flights.clear(); }
