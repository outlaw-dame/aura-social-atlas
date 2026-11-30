/**
 * Living with Fedizen's rate limit (server only).
 *
 * Fedizen answers 429 Too Many Requests when Atlas asks too much (seen live on Railway, 2026-11-22, after repeated
 * native Home loads). Asking again straight away only extends it, so:
 * - after a 429, that account's requests wait out Fedizen's Retry-After (seconds or an HTTP date; 1 s to 2 min, 15 s
 *   when Fedizen doesn't say) without being sent;
 * - Atlas's server reaches Fedizen from one address, so when several different accounts are limited within a minute,
 *   the limit is likely per address and every account waits;
 * - single-post reads are kept for 30 s per account (repeat loads read each post again), and dropped as soon as that
 *   account writes anything, so its own likes, boosts and replies always show at once.
 * Accounts are told apart by a hash of their token; no token is kept here.
 */

import { fedizenGraphqlBudget, fedizenInstanceBudget } from './fedizen-instance-budget';
import { _resetMicrocache, forgetMicrocache } from './fedizen-microcache';

const DEFAULT_WAIT_MS = 15_000;
const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 120_000;
const SHARED_WINDOW_MS = 60_000;
const SHARED_AFTER_ACCOUNTS = 3;
const RECENT_LIMIT = 512;
const ACCOUNT_LIMIT = 5_000;
export const STATUS_CACHE_MS = 30_000;
const STATUS_CACHE_MAX = 500;

/** How long Fedizen asked Atlas to wait, from its Retry-After header, kept within 1 s and 2 min. */
export function retryAfterMs(header: string | null | undefined, now: number = Date.now()): number {
  const value = header?.trim();
  let ms = DEFAULT_WAIT_MS;
  if (value) {
    if (/^\d+$/.test(value)) ms = Number(value) * 1000;
    else {
      const at = Date.parse(value);
      if (!Number.isNaN(at)) ms = at - now;
    }
  }
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ms));
}

/** A short, non-reversible name for an account's token (SHA-256, first 16 bytes, hex). */
/** Full non-reversible bearer fingerprint for atomic DB revocation checks. */
export async function grantSha256(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
/** Short process-local key; full SHA-256 is used for durable DB equality. */
export async function accountKey(token: string): Promise<string> {
  return (await grantSha256(token)).slice(0, 32);
}

const waitUntil = new Map<string, number>();
let sharedUntil = 0;
const recent: { account: string; at: number }[] = [];

/** How much longer this account must wait before asking Fedizen again (0: it may ask now). */
export function waitLeft(account: string, now: number = Date.now()): number {
  const own = waitUntil.get(account) ?? 0;
  if (own && own <= now) waitUntil.delete(account);
  return Math.max(0, own - now, sharedUntil - now);
}

/** The longest Atlas holds a request for Fedizen's limit to pass, rather than refusing it at once. */
export const HOLD_MAX_MS = 10_000;

/**
 * Waits out a short limit (up to HOLD_MAX_MS) so a like, a reply or opening a conversation goes through a moment late
 * instead of failing; true when the request may go now, false when the limit is longer (the caller refuses it).
 */
export async function holdForLimit(account: string, maxMs: number = HOLD_MAX_MS): Promise<boolean> {
  const left = waitLeft(account);
  if (left <= 0) return true;
  if (left > maxMs) return false;
  await new Promise(r => setTimeout(r, left + 50));
  return waitLeft(account) <= 0;
}

/** Fedizen said 429 to this account: it waits, and when several accounts were limited lately, all of them do. */
export function noteRateLimited(account: string, retryAfter: string | null | undefined, now: number = Date.now()): number {
  const ms = retryAfterMs(retryAfter, now);
  waitUntil.set(account, Math.max(waitUntil.get(account) ?? 0, now + ms));
  recent.push({ account, at: now });
  while (recent.length && recent[0].at < now - SHARED_WINDOW_MS) recent.shift();
  // A burst of distinct 429s must not retain every request in memory.
  while (recent.length > RECENT_LIMIT) recent.shift();
  if (new Set(recent.map(r => r.account)).size >= SHARED_AFTER_ACCOUNTS) sharedUntil = Math.max(sharedUntil, now + ms);
  if (waitUntil.size > ACCOUNT_LIMIT) {
    for (const [k, until] of waitUntil) if (until <= now) waitUntil.delete(k);
    // Three separately rate-limited users imply shared upstream pressure.
    // Preserve their collective hold if we must evict very old account keys.
    if (waitUntil.size > ACCOUNT_LIMIT) {
      sharedUntil = Math.max(sharedUntil, now + ms);
      while (waitUntil.size > ACCOUNT_LIMIT) waitUntil.delete(waitUntil.keys().next().value!);
    }
  }
  return ms;
}

type Cached = { at: number; value: unknown };
const statuses = new Map<string, Cached>();
/**
 * An outgoing authenticated GET can begin before an owner's mutation and
 * finish afterward. Deleting caches alone is insufficient: that late GET
 * can recreate a pre-mutation status cache entry and return stale state.
 *
 * Each owner gets a unique, opaque in-memory generation object. A write
 * replaces the generation; a late read must not publish or cache its result.
 * The map is bounded; eviction also fences any older in-flight witnesses,
 * rather than allowing the old generation to become valid again.
 */
const READ_EPOCH_MAX = ACCOUNT_LIMIT;
const readEpochs = new Map<string, object>();

/**
 * A handler can capture a grant before disconnect and begin its first read
 * only AFTER all existing read epochs have been fenced. A generation check
 * alone would treat that late-start read as fresh. Retire the prior token-hash
 * until an authorized connectionFor lookup confirms it is still a live grant.
 *
 * Only hashed token keys are kept, bounded by ACCOUNT_LIMIT. After a very
 * large number of retired grants, evicted tombstones trigger a conservative
 * mode requiring explicit DB-validated grant activation for EVERY token,
 * rather than ever reauthorizing a discarded retirement implicitly.
 *
 * This protects one running process. Multi-replica release still requires
 * shared, durable lease/revocation coordination.
 */
const retiredGrants = new Set<string>();
const validatedGrants = new Set<string>();
/**
 * Unlike read epochs, these change ONLY when a grant is retired or freshly
 * activated by a successful OAuth reconnect. A write or GraphQL result that
 * started under the old grant must be denied even if Fedizen reissues the
 * same bearer string on reconnect. Eviction fails a pending witness closed.
 */
const grantEpochs = new Map<string, object>();
function rotateGrantEpoch(account: string): object {
  const epoch = {};
  grantEpochs.delete(account);
  grantEpochs.set(account, epoch);
  while (grantEpochs.size > ACCOUNT_LIMIT) grantEpochs.delete(grantEpochs.keys().next().value!);
  return epoch;
}
export function accountGrantEpoch(account: string): object {
  return grantEpochs.get(account) ?? rotateGrantEpoch(account);
}
export function isCurrentGrantEpoch(account: string, epoch: object): boolean {
  return grantEpochs.get(account) === epoch;
}
let requireValidatedGrant = false;
export function isUsableAccountGrant(account: string): boolean {
  return !retiredGrants.has(account) &&
    (!requireValidatedGrant || validatedGrants.has(account));
}
export function retireAccountGrant(account: string): void {
  rotateGrantEpoch(account);
  forgetAccountReads(account);
  validatedGrants.delete(account);
  retiredGrants.delete(account);
  retiredGrants.add(account);
  if (retiredGrants.size > ACCOUNT_LIMIT) {
    retiredGrants.delete(retiredGrants.values().next().value!);
    requireValidatedGrant = true;
  }
}
/**
 * A DB lookup establishes that a non-retired grant is still connected. It
 * cannot resurrect a locally retired bearer: after a failed delete, the old
 * DB row may still exist, and a lookup racing disconnect can observe it.
 * Only successful owner-consented OAuth reconnect may clear retirement.
 */
export function validateAccountGrant(account: string): boolean {
  if (retiredGrants.has(account)) return false;
  // Once bounded retirement history has overflowed, a previously retired
  // hash could have been evicted. Fail closed for unknown keys rather than
  // reactivating it through a stale DB row.
  if (requireValidatedGrant && !validatedGrants.has(account)) return false;
  validatedGrants.delete(account);
  validatedGrants.add(account);
  while (validatedGrants.size > ACCOUNT_LIMIT) validatedGrants.delete(validatedGrants.values().next().value!);
  return true;
}

/** Call only after the owner completes a fresh OAuth grant and DB upsert. */
export function activateAccountGrantAfterConnect(account: string): void {
  rotateGrantEpoch(account);
  retiredGrants.delete(account);
  // Also clears in-flight reads for any older bearer with the same hash.
  forgetAccountReads(account);
  validatedGrants.delete(account);
  validatedGrants.add(account);
  while (validatedGrants.size > ACCOUNT_LIMIT) validatedGrants.delete(validatedGrants.values().next().value!);
}

function newReadEpoch(account: string): object {
  const epoch = {};
  readEpochs.delete(account);
  readEpochs.set(account, epoch);
  while (readEpochs.size > READ_EPOCH_MAX) readEpochs.delete(readEpochs.keys().next().value!);
  return epoch;
}
export function accountReadEpoch(account: string): object {
  return readEpochs.get(account) ?? newReadEpoch(account);
}
export function isCurrentReadEpoch(account: string, epoch: object): boolean {
  return readEpochs.get(account) === epoch;
}

const cacheKey = (account: string, path: string) => `${account} ${path}`;

/** A post this account read within the last 30 s, if any. */
export function cachedStatus(account: string, path: string, now: number = Date.now()): unknown | undefined {
  const key = cacheKey(account, path);
  const hit = statuses.get(key);
  if (!hit) return undefined;
  if (now - hit.at > STATUS_CACHE_MS) { statuses.delete(key); return undefined; }
  return hit.value;
}

export function keepStatus(account: string, path: string, value: unknown, now: number = Date.now()): void {
  if (statuses.size >= STATUS_CACHE_MAX) statuses.delete(statuses.keys().next().value as string);
  statuses.set(cacheKey(account, path), { at: now, value });
}

/** This account changed something on Fedizen: what it read before may no longer be true. */
export function forgetAccountReads(account: string): void {
  // Fence in-flight reads BEFORE clearing previous answers. The completing
  // fetch's caller will fail closed instead of resurrecting old responses.
  newReadEpoch(account);
  const prefix = `${account} `;
  for (const key of statuses.keys()) if (key.startsWith(prefix)) statuses.delete(key);
  // And its micro-cached reads (fedizen-microcache.ts), so its own like, reply or block shows on the next read.
  forgetMicrocache(account);
}

/** Test seam. */
export function resetRateLimitState(): void {
  fedizenInstanceBudget.reset();
  fedizenGraphqlBudget.reset();
  waitUntil.clear(); statuses.clear(); readEpochs.clear(); grantEpochs.clear(); retiredGrants.clear(); validatedGrants.clear(); requireValidatedGrant = false; recent.length = 0; sharedUntil = 0;
  _resetMicrocache();
}
