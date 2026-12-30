/**
 * Staging-only check for the single-step "Sign in with Fedizen" plan: can ONE Fedizen authorization give Atlas both
 * who the person is (OIDC ID token) and API access (read write follow)? It runs for a signed-in Atlas account, once,
 * and answers only yes/no questions. The grant it gets is submitted for immediate revocation and never stored; no token, claim,
 * handle or email is returned or logged. Gated by ATLAS_FEDIZEN_ACCEPTANCE_PROBES (fedizen-signin-check.functions).
 */
import { FEDIZEN } from './fedizen-feed';
import { FEDIZEN_USER_AGENT } from './fedizen-http';
import { readBoundedFedizenJson } from './fedizen-bounded-json';
import { fedizenOAuthStateKey, fedizenOAuthStatePattern, validFedizenOAuthCallback } from './fedizen-oauth-state';
import { consumeOAuthState, parseFedizenOAuthApp } from './fedizen.server';
import { BONFIRE_PROVIDER } from './bonfire-auth';
import { FEDIZEN_OIDC, SINGLE_SIGNIN_SCOPE, nonceFor, verifyIdToken, type IdTokenProblem } from './fedizen-oidc.server';

export const SIGNIN_CHECK_PATH = '/fedizen-sign-in-check';
const MAX_AGE_MS = 15 * 60_000;

const b64url = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

type App = { client_id: string; client_secret: string };
export type Registration = 'stored' | 'mastodon-apps' | 'dynamic-registration';

export const checkDeps = {
  db: async () => (await import('@/integrations/supabase/client.server')).supabaseAdmin,
  fetch: (u: string, i?: RequestInit) => fetch(u, i),
  /** Home through Atlas's own allowlisted, schema-checked read, so "works" means what the feed itself would accept. */
  readHome: async (token: string): Promise<boolean> => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(token, '/api/v1/timelines/home?limit=20');
    return r.status === 200 && !r.failure && !r.issues?.length;
  },
  /** Server-owned provider identity, not the browser's metadata or email. */
  expectedSubject: async (owner: string): Promise<string | null> => {
    const db = await checkDeps.db();
    const { data, error } = await db.auth.admin.getUserById(owner);
    if (error || data.user?.id !== owner) return null;
    return verifiedBonfireSubject(data.user.identities);
  },
};

export function verifiedBonfireSubject(identities: readonly { provider: string; identity_data?: Record<string, unknown> }[] | null | undefined): string | null {
  const matched = identities?.filter(i => i.provider === BONFIRE_PROVIDER);
  if (matched?.length !== 1) return null;
  const data = matched[0].identity_data;
  return data?.iss === FEDIZEN && typeof data.sub === 'string' && data.sub.length > 0 &&
    data.sub.length <= 256 && !/[\x00-\x1f\x7f]/.test(data.sub) ? data.sub : null;
}

const json = async (r: Response, max = 65_536): Promise<Record<string, unknown> | null> => {
  if (!r.ok) { await r.body?.cancel().catch(() => undefined); return null; }
  try {
    const v = await readBoundedFedizenJson(r, max);
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
};

/** Refuse any diagnostic client used by a different callback or a durable
 * resource grant; revocation must never target an ordinary Atlas client. */
async function isolatedCheckClient(app: App, redirectUri: string): Promise<boolean> {
  const db = await checkDeps.db();
  const [other, linked] = await Promise.all([
    db.from('fedizen_oauth_apps').select('redirect_uri').eq('client_id', app.client_id).neq('redirect_uri', redirectUri).limit(1).maybeSingle(),
    db.from('fedizen_connections').select('user_id').eq('client_id', app.client_id).limit(1).maybeSingle(),
  ]);
  return !other.error && !linked.error && !other.data && !linked.data;
}
async function storedClient(redirectUri: string): Promise<App | null> {
  const db = await checkDeps.db();
  const { data, error } = await db.from('fedizen_oauth_apps').select('client_id, client_secret').eq('redirect_uri', redirectUri).maybeSingle();
  if (error) throw new Error('Check client unavailable');
  const app = parseFedizenOAuthApp(data);
  if (app && !(await isolatedCheckClient(app, redirectUri))) throw new Error('Check client is not isolated');
  return app;
}

/** The client for this check's callback: kept from before, else registered through /api/v1/apps, else RFC 7591. */
async function clientFor(redirectUri: string): Promise<{ app: App; how: Registration } | null> {
  const db = await checkDeps.db();
  const kept = await storedClient(redirectUri);
  if (kept) return { app: kept, how: 'stored' };
  const post = (url: string, body: unknown) => checkDeps.fetch(url, {
    method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
    body: JSON.stringify(body),
  }).catch(() => null);
  let how: Registration = 'mastodon-apps';
  let r = await post(`${FEDIZEN}/api/v1/apps`, { client_name: 'Atlas sign-in check', redirect_uris: redirectUri, scopes: SINGLE_SIGNIN_SCOPE, website: new URL(redirectUri).origin });
  let app = r ? parseFedizenOAuthApp(await json(r)) : null;
  if (!app) {
    how = 'dynamic-registration';
    r = await post(FEDIZEN_OIDC.register, {
      client_name: 'Atlas sign-in check', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], scope: SINGLE_SIGNIN_SCOPE, token_endpoint_auth_method: 'client_secret_post',
    });
    app = r ? parseFedizenOAuthApp(await json(r)) : null;
  }
  if (!app || !(await isolatedCheckClient(app, redirectUri))) return null;
  let saved = await db.from('fedizen_oauth_apps').upsert({ redirect_uri: redirectUri, ...app, scopes: SINGLE_SIGNIN_SCOPE });
  if (saved.error?.code === '42703') saved = await db.from('fedizen_oauth_apps').upsert({ redirect_uri: redirectUri, ...app });
  if (saved.error) return null;
  return { app, how };
}

export async function startSigninCheck(userId: string, redirectUri: string, sessionId: unknown): Promise<{ url: string; registration: Registration } | { url: null; error: 'registration' | 'storage' | 'identity' }> {
  const state = random(24), verifier = random(48);
  const key = await fedizenOAuthStateKey('check', userId, sessionId, state);
  if (!key || !validFedizenOAuthCallback(redirectUri, 'check')) return { url: null, error: 'storage' };
  if (!(await checkDeps.expectedSubject(userId).catch(() => null))) return { url: null, error: 'identity' };
  const client = await clientFor(redirectUri).catch(() => null);
  if (!client) return { url: null, error: 'registration' };
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const db = await checkDeps.db();
  const { error: clearError } = await db.from('fedizen_oauth_states').delete().eq('user_id', userId).like('redirect_uri', fedizenOAuthStatePattern('check'));
  if (clearError) return { url: null, error: 'storage' };
  const { error } = await db.from('fedizen_oauth_states').insert({ state: key, user_id: userId, code_verifier: verifier, redirect_uri: redirectUri });
  if (error) return { url: null, error: 'storage' };
  const q = new URLSearchParams({
    client_id: client.app.client_id, redirect_uri: redirectUri, response_type: 'code', scope: SINGLE_SIGNIN_SCOPE,
    state, nonce: await nonceFor(verifier), code_challenge: challenge, code_challenge_method: 'S256',
  });
  return { url: `${FEDIZEN_OIDC.authorize}?${q}`, registration: client.how };
}

/** Redacted capability evidence, never an authorization decision. */
type Cleanup = 'absent' | 'accepted' | 'accepted on retry' | 'network' | 'timeout' | 'rate limited' | 'server error' | 'rejected' | 'unexpected status';
export type SigninCheckAnswers = {
  tokenEndpoint: 'ok' | 'refused' | 'unreachable';
  accessToken: boolean;
  bearerToken: boolean;
  idToken: boolean;
  idTokenCheck: 'valid' | IdTokenProblem | 'absent';
  scopeGranted: 'all' | 'partial' | 'not-stated';
  refreshToken: boolean;
  matchesSignedInSubject: boolean | null;
  userInfoSubjectMatches: boolean | null;
  restVerifyCredentials: boolean;
  restHome: boolean;
  graphqlMe: boolean;
  sameAccountByUsername: boolean | null;
  subMatchesRestAccountId: boolean | null;
  subMatchesGraphqlAccountId: boolean | null;
  restAndGraphqlSameId: boolean | null;
  matchesConnectedAccount: boolean | null;
  emailInIdToken: boolean;
  emailVerified: boolean | null;
  accessCleanup: Cleanup;
  refreshCleanup: Cleanup;
  revoked: boolean;
};

const localName = (v: unknown) => typeof v === 'string'
  ? /^@?([a-z0-9_.-]{1,64})(?:@fedizen\.net)?$/i.exec(v)?.[1]?.toLowerCase() ?? null : null;
const token = (v: unknown): string | null => typeof v === 'string' && v.length > 0 && v.length <= 8192 && !/[\x00-\x20\x7f]/.test(v) ? v : null;
const id = (v: unknown): string | null => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\x00-\x20\x7f]/.test(v) ? v : null;

async function revokeOnce(value: string, kind: 'access_token' | 'refresh_token', app: App): Promise<{ outcome: Cleanup; retry: boolean }> {
  const signal = AbortSignal.timeout(2500);
  try {
    const r = await checkDeps.fetch(`${FEDIZEN}/oauth/revoke`, {
      method: 'POST', redirect: 'manual', cache: 'no-store', signal,
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
      body: new URLSearchParams({ token: value, token_type_hint: kind, client_id: app.client_id, client_secret: app.client_secret }),
    });
    await r.body?.cancel().catch(() => undefined);
    if (r.status === 200) return { outcome: 'accepted', retry: false };
    if (r.status === 429) return { outcome: 'rate limited', retry: false };
    if (r.status >= 500) return { outcome: 'server error', retry: !r.headers.has('retry-after') && [500, 502, 503, 504].includes(r.status) };
    return { outcome: r.status >= 400 ? 'rejected' : 'unexpected status', retry: false };
  } catch { return { outcome: signal.aborted ? 'timeout' : 'network', retry: true }; }
}

async function revokeCheckToken(value: string, kind: 'access_token' | 'refresh_token', app: App): Promise<Cleanup> {
  const first = await revokeOnce(value, kind, app);
  if (!first.retry) return first.outcome;
  await new Promise(resolve => setTimeout(resolve, 250 + Math.floor(Math.random() * 150)));
  const second = await revokeOnce(value, kind, app);
  return second.outcome === 'accepted' ? 'accepted on retry' : second.outcome;
}

export async function finishSigninCheck(
  userId: string, sessionId: unknown, code: string, state: string,
): Promise<{ ok: true; answers: SigninCheckAnswers } | { ok: false; error: 'expired' | 'client' | 'identity' }> {
  const db = await checkDeps.db();
  const st = await consumeOAuthState(db, userId, sessionId, state, 'check').catch(() => null);
  const age = st ? Date.now() - new Date(st.created_at).getTime() : NaN;
  if (!st || !Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) return { ok: false, error: 'expired' };
  const expected = await checkDeps.expectedSubject(userId).catch(() => null);
  if (!expected) return { ok: false, error: 'identity' };
  // A callback never registers a replacement app; that couldn't be the code's issuer.
  const app = await storedClient(st.redirect_uri).catch(() => null);
  if (!app) return { ok: false, error: 'client' };

  const answers: SigninCheckAnswers = {
    tokenEndpoint: 'unreachable', accessToken: false, bearerToken: false, idToken: false, idTokenCheck: 'absent',
    scopeGranted: 'not-stated', refreshToken: false, matchesSignedInSubject: null, userInfoSubjectMatches: null,
    restVerifyCredentials: false, restHome: false, graphqlMe: false, sameAccountByUsername: null,
    subMatchesRestAccountId: null, subMatchesGraphqlAccountId: null, restAndGraphqlSameId: null,
    matchesConnectedAccount: null, emailInIdToken: false, emailVerified: null, accessCleanup: 'absent', refreshCleanup: 'absent', revoked: false,
  };
  const r = await checkDeps.fetch(FEDIZEN_OIDC.token, {
    method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: st.redirect_uri, code_verifier: st.code_verifier, client_id: app.client_id, client_secret: app.client_secret }),
  }).catch(() => null);
  if (!r) return { ok: true, answers };
  const grant = await json(r);
  answers.tokenEndpoint = grant ? 'ok' : 'refused';
  if (!grant) return { ok: true, answers };

  const access = token(grant.access_token), refresh = token(grant.refresh_token);
  const jwt = typeof grant.id_token === 'string' ? grant.id_token : null;
  answers.accessToken = !!access;
  answers.bearerToken = !!access && typeof grant.token_type === 'string' && grant.token_type.toLowerCase() === 'bearer';
  answers.idToken = !!jwt;
  answers.refreshToken = !!refresh;
  if (typeof grant.scope === 'string' && grant.scope.length <= 512) {
    const got = new Set(grant.scope.split(/\s+/));
    answers.scopeGranted = SINGLE_SIGNIN_SCOPE.split(' ').every(s => got.has(s)) ? 'all' : 'partial';
  }
  try {
    if (!jwt) return { ok: true, answers };
    const v = await verifyIdToken(jwt, { clientId: app.client_id, nonce: await nonceFor(st.code_verifier), accessToken: access });
    answers.idTokenCheck = v.ok ? 'valid' : v.problem;
    if (!v.ok) return { ok: true, answers };
    const claims = v.claims;
    answers.matchesSignedInSubject = claims.sub === expected;
    answers.emailInIdToken = typeof claims.email === 'string' && !!claims.email;
    answers.emailVerified = typeof claims.email_verified === 'boolean' ? claims.email_verified : null;
    // Do not fetch private Home for a different provider subject or an invalid
    // or unrecognized access token. Identity metadata is checked before Home.
    if (!answers.matchesSignedInSubject || !access || !answers.bearerToken) return { ok: true, answers };

    const bearer = { authorization: `Bearer ${access}`, accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT };
    const get = (path: string) => checkDeps.fetch(`${FEDIZEN}${path}`, { headers: bearer, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10_000) }).catch(() => null);
    const [info, me, gql] = await Promise.all([
      get('/openid/userinfo'),
      get('/api/v1/accounts/verify_credentials'),
      checkDeps.fetch(`${FEDIZEN}/api/graphql`, {
        method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10_000),
        headers: { ...bearer, 'content-type': 'application/json' }, body: JSON.stringify({ query: 'query AtlasSigninCheck { me { accountId } }' }),
      }).catch(() => null),
    ]);
    const [userInfo, account, g] = await Promise.all([info ? json(info) : null, me ? json(me) : null, gql ? json(gql) : null]);
    const infoSub = id(userInfo?.sub);
    const restId = id(account?.id);
    const gqlData = g && !g.errors && typeof g.data === 'object' && g.data ? (g.data as { me?: { accountId?: unknown } }).me : null;
    const gqlId = id(gqlData?.accountId);
    answers.userInfoSubjectMatches = infoSub === null ? null : infoSub === claims.sub;
    answers.restVerifyCredentials = restId !== null;
    answers.graphqlMe = gqlId !== null;
    answers.subMatchesRestAccountId = restId === null ? null : restId === claims.sub;
    answers.subMatchesGraphqlAccountId = gqlId === null ? null : gqlId === claims.sub;
    answers.restAndGraphqlSameId = restId && gqlId ? restId === gqlId : null;
    const apiName = localName(account?.acct ?? account?.username), oidcName = localName(claims.preferred_username);
    answers.sameAccountByUsername = apiName && oidcName ? apiName === oidcName : null;
    if (restId) {
      const { data: conn, error } = await db.from('fedizen_connections').select('account_handle').eq('user_id', userId).maybeSingle();
      const linked = error ? null : localName(conn?.account_handle);
      answers.matchesConnectedAccount = linked && apiName ? linked === apiName : null;
    }
    // The same-signed-in subject must also be bound to the resource bearer
    // by UserInfo or the REST account ID itself. GraphQL accountId alone may
    // identify an account with several personas, so it is not REST Home proof.
    if (restId && answers.userInfoSubjectMatches !== false &&
        (answers.userInfoSubjectMatches === true || answers.subMatchesRestAccountId === true)) {
      answers.restHome = await checkDeps.readHome(access).catch(() => false);
    }
    return { ok: true, answers };
  } catch {
    return { ok: true, answers };
  } finally {
    // Always attempt cleanup, independently for both returned tokens, even
    // on malformed ID tokens, wrong identity, or later probe/storage failure.
    // A pair may share provider state. Retire renewal authority first, then
    // always attempt the access token, even when refresh cleanup failed.
    if (refresh) answers.refreshCleanup = await revokeCheckToken(refresh, 'refresh_token', app);
    if (access) answers.accessCleanup = await revokeCheckToken(access, 'access_token', app);
    answers.revoked = (!!access || !!refresh) && [answers.refreshCleanup, answers.accessCleanup]
      .every(v => v === 'absent' || v === 'accepted' || v === 'accepted on retry');
    console.info('Fedizen single sign-in check', answers);
  }
}
