/**
 * Fedizen's OpenID Connect side (bonfire_open_id: https://fedizen.net/.well-known/openid-configuration), checked the
 * way OpenID Connect Core 1.0 §3.1.3.7 says a client must check an ID token. Web Crypto only (no JOSE library):
 * Fedizen signs with RS256 (RSA) and ES256 (P-256), and nothing else is accepted.
 *
 * Server only. Nothing here logs or returns a token or a claim value; callers get booleans and fixed reasons.
 */
import { FEDIZEN } from './fedizen-feed';
import { readBoundedFedizenJson } from './fedizen-bounded-json';

export const FEDIZEN_OIDC = {
  issuer: FEDIZEN,
  authorize: `${FEDIZEN}/openid/authorize`,
  token: `${FEDIZEN}/openid/token`,
  jwks: `${FEDIZEN}/openid/jwks`,
  register: `${FEDIZEN}/openid/register`,
} as const;

/** Identity and API access in one consent: what the single-step sign-in asks Fedizen for. */
export const SINGLE_SIGNIN_SCOPE = 'openid profile email read write follow';

const enc = new TextEncoder();
const b64url = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s: string) => {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(t + '='.repeat((4 - (t.length % 4)) % 4)), c => c.charCodeAt(0));
};

/**
 * The OIDC nonce for a sign-in, derived from its PKCE verifier (kept server-side with the state), so the nonce needs
 * no storage of its own and can't be known without the verifier.
 */
export async function nonceFor(verifier: string): Promise<string> {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(`atlas-oidc-nonce:${verifier}`)));
}

export type Jwk = { kty?: string; kid?: string; alg?: string; crv?: string; n?: string; e?: string; x?: string; y?: string; use?: string };
export type IdTokenProblem =
  | 'malformed' | 'unsupported-alg' | 'unknown-key' | 'bad-signature'
  | 'issuer' | 'audience' | 'azp' | 'expired' | 'issued-in-future' | 'issued-at' | 'not-yet-valid' | 'nonce' | 'no-subject' | 'access-token-hash';
export type IdTokenClaims = { sub: string; preferred_username?: string; email?: string; email_verified?: boolean; iss: string; aud: string | string[]; exp: number; iat?: number; nbf?: number; nonce?: string; azp?: string; at_hash?: string };

const ALGS = {
  RS256: { kty: 'RSA', importAs: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verifyAs: { name: 'RSASSA-PKCS1-v1_5' } },
  ES256: { kty: 'EC', importAs: { name: 'ECDSA', namedCurve: 'P-256' }, verifyAs: { name: 'ECDSA', hash: 'SHA-256' } },
} as const;

/** Fedizen's signing keys, kept 10 minutes; an unknown kid refetches once (key rotation). */
let jwksCache: { at: number; keys: Jwk[] } | null = null;
export const oidcDeps = { fetch: (u: string, i?: RequestInit) => fetch(u, i), now: () => Date.now() };

async function fedizenKeys(force = false): Promise<Jwk[]> {
  if (!force && jwksCache && oidcDeps.now() - jwksCache.at < 600_000) return jwksCache.keys;
  const r = await oidcDeps.fetch(FEDIZEN_OIDC.jwks, { headers: { accept: 'application/json' }, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(8000) });
  if (!r.ok) { await r.body?.cancel().catch(() => undefined); throw new Error('jwks unavailable'); }
  const value = await readBoundedFedizenJson(r, 262_144);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid jwks');
  const body = value as { keys?: unknown };
  const keys = Array.isArray(body.keys) ? (body.keys.filter(k => k && typeof k === 'object') as Jwk[]).slice(0, 200) : [];
  jwksCache = { at: oidcDeps.now(), keys };
  return keys;
}
export const forgetFedizenKeys = () => { jwksCache = null; };

/**
 * Checks an ID token from Fedizen's token endpoint: signature by one of Fedizen's published keys, issuer, audience
 * (and azp when there are several), expiry with 60 s of clock leeway, issue time, nonce, and a subject.
 */
export async function verifyIdToken(
  idToken: string,
  expected: { clientId: string; nonce: string; accessToken?: string | null },
): Promise<{ ok: true; claims: IdTokenClaims } | { ok: false; problem: IdTokenProblem }> {
  const parts = typeof idToken === 'string' && idToken.length < 16_384 ? idToken.split('.') : [];
  if (parts.length !== 3) return { ok: false, problem: 'malformed' };
  let header: { alg?: string; kid?: string; typ?: string; crit?: unknown; b64?: unknown }, claims: IdTokenClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(fromB64url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
  } catch { return { ok: false, problem: 'malformed' }; }
  if (!header || typeof header !== 'object' || !claims || typeof claims !== 'object') return { ok: false, problem: 'malformed' };
  if (Array.isArray(header) || Array.isArray(claims) || header.crit !== undefined || header.b64 !== undefined) return { ok: false, problem: 'malformed' };
  const alg = header.alg === 'RS256' || header.alg === 'ES256' ? ALGS[header.alg] : null;
  if (!alg) return { ok: false, problem: 'unsupported-alg' };

  const pick = (keys: Jwk[]) => keys.filter(k => k.kty === alg.kty && (!k.alg || k.alg === header.alg) && (!k.use || k.use === 'sig') && (header.kid ? k.kid === header.kid : true));
  let candidates: Jwk[];
  try {
    candidates = pick(await fedizenKeys());
    if (!candidates.length && header.kid) candidates = pick(await fedizenKeys(true));
  } catch { return { ok: false, problem: 'unknown-key' }; }
  if (!candidates.length) return { ok: false, problem: 'unknown-key' };

  const signed = enc.encode(`${parts[0]}.${parts[1]}`);
  let sig: Uint8Array;
  try { sig = fromB64url(parts[2]); } catch { return { ok: false, problem: 'malformed' }; }
  let good = false;
  for (const jwk of candidates.slice(0, 50)) {
    try {
      const { kty, crv, n, e, x, y } = jwk;
      const key = await crypto.subtle.importKey('jwk', { kty, crv, n, e, x, y, ext: true } as JsonWebKey, alg.importAs, false, ['verify']);
      if (await crypto.subtle.verify(alg.verifyAs, key, sig as BufferSource, signed as BufferSource)) { good = true; break; }
    } catch { /* not this key */ }
  }
  if (!good) return { ok: false, problem: 'bad-signature' };

  if (claims.iss !== FEDIZEN_OIDC.issuer) return { ok: false, problem: 'issuer' };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.length || aud.some(a => typeof a !== 'string' || !a) || !aud.includes(expected.clientId)) return { ok: false, problem: 'audience' };
  if ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== expected.clientId) return { ok: false, problem: 'azp' };
  const now = oidcDeps.now() / 1000;
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp + 60 <= now) return { ok: false, problem: 'expired' };
  if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)) return { ok: false, problem: 'issued-at' };
  if (claims.iat > now + 300) return { ok: false, problem: 'issued-in-future' };
  if (claims.iat > claims.exp) return { ok: false, problem: 'issued-at' };
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || claims.nbf > now + 60)) return { ok: false, problem: 'not-yet-valid' };
  if (claims.nonce !== expected.nonce) return { ok: false, problem: 'nonce' };
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 256 || /[\x00-\x1f\x7f]/.test(claims.sub)) return { ok: false, problem: 'no-subject' };
  // In code flow at_hash is optional; if supplied, both supported JWS
  // algorithms use the first 128 bits of SHA-256 of the access token.
  if (claims.at_hash !== undefined) {
    if (!expected.accessToken || typeof claims.at_hash !== 'string') return { ok: false, problem: 'access-token-hash' };
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(expected.accessToken)));
    if (claims.at_hash !== b64url(digest.slice(0, digest.length / 2))) return { ok: false, problem: 'access-token-hash' };
  }
  return { ok: true, claims };
}
