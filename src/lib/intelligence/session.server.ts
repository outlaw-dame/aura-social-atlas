import { createClient } from '@supabase/supabase-js';
import { confirmLiveSession, confirmStreamSession, boundedAuthFetchSignal } from '@/integrations/supabase/live-session.server';

/**
 * The signed-in Atlas user behind a plain API route (server functions get this from requireSupabaseAuth): the Supabase
 * access token in the Authorization header, verified by Supabase. Null when missing or invalid.
 */
/**
 * Capture an already-verified JWT and recheck the original Supabase session.
 * A fresh browser JWT must not silently replace the authority for an old
 * stream. Strictly refuse expiry even if the 15-second Auth cache is warm.
 */
export function capturedLiveSessionContinuation(
  supabase: Parameters<typeof confirmLiveSession>[0],
  token: string,
  claims: Parameters<typeof confirmLiveSession>[2],
  now: () => number = Date.now,
): (forceFresh?: boolean) => Promise<boolean> {
  let retired = false;
  return async (forceFresh = false) => {
    if (retired) return false;
    const current = now();
    // Supabase user-session JWTs have a session_id. Without one, the
    // ordinary request admission has no positive cache; on a
    // long-lived stream that would hit Auth on EVERY chunk. Refuse an
    // unidentifiable live session rather than amplify network traffic.
    if (typeof claims.session_id !== 'string' || !claims.session_id) return false;
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) ||
        claims.exp * 1000 <= current) return false;
    if (!(await confirmStreamSession(supabase, token, claims, current, forceFresh))) retired = true;
    return !retired;
  };
}

/** A verified session bound to the JWT from this exact incoming request. */
export type LiveRequestSession = {
  userId: string;
  /** Recheck the same Supabase session before private bytes leave Atlas. */
  mayContinue(forceFresh?: boolean): Promise<boolean>;
};

/**
 * Capture the session *once*, not a new JWT or cookie on each stream chunk.
 * Only continuation checks use the stream-specific 15-second Auth lease/flight
 * coalescing. On expiration or Auth errors the stream is denied closed.
 */
export async function liveSessionFromRequest(request: Request): Promise<LiveRequestSession | null> {
  const url = process.env['SUPABASE_URL'], key = process.env['SUPABASE_PUBLISHABLE_KEY'];
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!url || !key || token.split('.').length !== 3) return null;
  // As in auth-middleware.ts: Supabase's newer opaque keys go in `apikey`, never as a bearer token.
  const opaque = key.startsWith('sb_publishable_') || key.startsWith('sb_secret_');
  const fetchWithKey: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    if (opaque && headers.get('Authorization') === `Bearer ${key}`) headers.delete('Authorization');
    headers.set('apikey', key);
    return fetch(input, { ...init, headers, signal: boundedAuthFetchSignal(input, init) });
  };
  const supabase = createClient(url, key, { global: { fetch: fetchWithKey }, auth: { storage: undefined, persistSession: false, autoRefreshToken: false } });
  const { data, error } = await supabase.auth.getClaims(token);
  if (error || typeof data?.claims?.sub !== 'string') return null;
  if (!(await confirmLiveSession(supabase, token, data.claims))) return null;
  const claims = data.claims;
  return {
    userId: claims.sub,
    mayContinue: capturedLiveSessionContinuation(supabase, token, claims),
  };
}

/** Compatibility for ordinary one-shot API endpoints. */
export async function userIdFromRequest(request: Request): Promise<string | null> {
  return (await liveSessionFromRequest(request))?.userId ?? null;
}
