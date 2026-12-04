/**
 * Supabase signature verification is not session revocation verification.
 * Every new private request checks Auth afresh; ONLY identical currently
 * outstanding checks share a flight. Never reuse completed positive
 * decisions for request admission. Long-lived stream continuations retain
 * their separately named, bounded lease until the stream witness rollout
 * can be measured. A stream lease NEVER admits a new request.
 */
import { createHash } from 'node:crypto';

type AuthLike = { auth: {
  getUser(jwt: string): Promise<{ data: { user: { id: string } | null }; error: unknown }>;
} };
type Claims = { sub?: unknown; session_id?: unknown; exp?: unknown };

export const CONFIRMED_FOR_MS = 15_000; // stream continuation only
export const SESSION_CHECK_TIMEOUT_MS = 2_500;
export const MAX_SESSION_CHECKS = 128;
const MAX_STREAM_LEASES = 1_000;
type Flight = { result: Promise<boolean> };
const inFlight = new Map<string, Flight>();
const streamLeases = new Map<string, number>();

export function forgetConfirmedSessions(): void {
  streamLeases.clear();
  inFlight.clear();
}

function identity(token: string, claims: Claims, now: number) {
  if (!token || typeof claims.sub !== 'string' || !claims.sub ||
      typeof claims.session_id !== 'string' || !claims.session_id ||
      typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) ||
      claims.exp * 1000 <= now) return null;
  return { sub: claims.sub, exp: claims.exp * 1000,
    key: JSON.stringify([claims.sub, claims.session_id, createHash('sha256').update(token).digest('hex')]) };
}

/** Externally observable Auth check is bounded. If an underlying client
 * ignores timeout, retain the flight slot until it settles: never launch
 * unbounded replacements. The actual production fetch also has a deadline.
 */
async function fresh(supabase: AuthLike, token: string, sub: string, key: string): Promise<boolean> {
  const existing = inFlight.get(key);
  if (existing) return existing.result;
  if (inFlight.size >= MAX_SESSION_CHECKS) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const actual = Promise.resolve().then(async () => {
    try {
      const { data, error } = await supabase.auth.getUser(token);
      return !error && data?.user?.id === sub;
    } catch { return false; }
  });
  const flight: Flight = { result: Promise.race([
    actual,
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), SESSION_CHECK_TIMEOUT_MS); }),
  ]).finally(() => { if (timer) clearTimeout(timer); }) };
  inFlight.set(key, flight);
  void actual.finally(() => {
    if (inFlight.get(key) === flight) inFlight.delete(key);
  });
  return flight.result;
}

/** No completed positive cache. Fail closed on invalid claims or overload. */
export async function confirmLiveSession(
  supabase: AuthLike, token: string, claims: Claims, now: number = Date.now(),
): Promise<boolean> {
  const id = identity(token, claims, now);
  if (!id) return false;
  const started = Date.now();
  const allowed = await fresh(supabase, token, id.sub, id.key);
  // Check expiry again using elapsed real time even when tests inject a clock.
  const valid = allowed && id.exp > now + Math.max(0, Date.now() - started);
  if (!valid) streamLeases.delete(id.key);
  return valid;
}

/** Explicit stream-only lease. No normal request can read this cache.
 * Its age is measured from check START, never a slow response completion.
 */
export async function confirmStreamSession(
  supabase: AuthLike, token: string, claims: Claims, now: number = Date.now(), forceFresh = false,
): Promise<boolean> {
  const id = identity(token, claims, now);
  if (!id) return false;
  const until = streamLeases.get(id.key);
  if (!forceFresh && until !== undefined && until > now) return true;
  streamLeases.delete(id.key);
  if (!(await confirmLiveSession(supabase, token, claims, now))) return false;
  if (streamLeases.size >= MAX_STREAM_LEASES && !streamLeases.has(id.key))
    streamLeases.delete(streamLeases.keys().next().value!);
  streamLeases.set(id.key, Math.min(now + CONFIRMED_FOR_MS, id.exp));
  return true;
}

/** Apply only to Auth network calls, not ordinary database queries. */
export function boundedAuthFetchSignal(input: RequestInfo | URL, init?: RequestInit): AbortSignal | undefined {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const existing = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  if (!/\/auth\/v1\//.test(new URL(url).pathname)) return existing ?? undefined;
  const timeout = AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS);
  return existing ? AbortSignal.any([existing, timeout]) : timeout;
}
