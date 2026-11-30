/**
 * Staging-only check for the single-step "Sign in with Fedizen" plan: can ONE Fedizen authorization give Atlas both
 * who the person is (OIDC ID token) and API access (read write follow)? It runs for a signed-in Atlas account, once,
 * and answers only yes/no questions. The grant it gets is revoked straight away and never stored; no token, claim,
 * handle or email is returned or logged. Gated by ATLAS_FEDIZEN_ACCEPTANCE_PROBES (fedizen-signin-check.functions).
 */
import { FEDIZEN } from './fedizen-feed';
import { FEDIZEN_USER_AGENT } from './fedizen-http';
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
  /** Mints and at once signs out one Supabase session for this account (question 6). */
  mintSession: async (email: string): Promise<boolean> => {
    const db = await checkDeps.db();
    const link = await db.auth.admin.generateLink({ type: 'magiclink', email });
    const hashed = link.data?.properties?.hashed_token;
    if (link.error || !hashed) return false;
    const { createClient } = await import('@supabase/supabase-js');
    const url = process.env['SUPABASE_URL'], key = process.env['SUPABASE_PUBLISHABLE_KEY'];
    if (!url || !key) return false;
    const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    const { data, error } = await client.auth.verifyOtp({ token_hash: hashed, type: 'magiclink' });
    const ok = !error && !!data.session?.access_token;
    // Only the session just made; the person's own sessions are untouched.
    if (data.session) await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
    return ok;
  },
};

/**
 * Staging-only one-use sign-in acceptance still sends real REST/GraphQL
 * probes. Do not let these bypass the same egress budget as production
 * transport. OIDC token exchange and revoke are separate security operations;
 * an exhausted feed budget MUST NOT suppress revocation.
 */
async function probeFetch(url: string, init: RequestInit): Promise<Response | null> {
  const pool = url === `${FEDIZEN}/api/graphql` ? 'graphql'
    : url.startsWith(`${FEDIZEN}/api/`) ? 'rest' : null;
  if (pool) {
    const { claimSharedFedizenBudget } = await import('./shared-fedizen-budget.server');
    if (await claimSharedFedizenBudget(pool, 'priority') !== 'admitted') return null;
  }
  const response = await checkDeps.fetch(url, init).catch(() => null);
  if (pool && response?.status === 429) {
    const [{ retryAfterMs }, { shareFedizenCooldown }] = await Promise.all([
      import('./fedizen-rate-limit'), import('./shared-fedizen-budget.server'),
    ]);
    await shareFedizenCooldown(pool, retryAfterMs(response.headers.get('retry-after')));
  }
  return response;
}

const json = async (r: Response, max = 65_536): Promise<Record<string, unknown> | null> => {
  const t = await r.text().catch(() => '');
  if (!t || t.length > max) return null;
  try { const v = JSON.parse(t); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
};
const asApp = (v: Record<string, unknown> | null): App | null =>
  v && typeof v.client_id === 'string' && v.client_id && v.client_id.length < 4096 && typeof v.client_secret === 'string' && v.client_secret && v.client_secret.length < 8192
    ? { client_id: v.client_id, client_secret: v.client_secret } : null;

/** The client for this check's callback: kept from before, else registered through /api/v1/apps, else RFC 7591. */
async function clientFor(redirectUri: string): Promise<{ app: App; how: Registration } | null> {
  const db = await checkDeps.db();
  const { data } = await db.from('fedizen_oauth_apps').select('client_id, client_secret').eq('redirect_uri', redirectUri).maybeSingle();
  const kept = asApp(data as Record<string, unknown> | null);
  if (kept) return { app: kept, how: 'stored' };
  const post = (url: string, body: unknown) => probeFetch(url, {
    method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
    body: JSON.stringify(body),
  });
  let how: Registration = 'mastodon-apps';
  let r = await post(`${FEDIZEN}/api/v1/apps`, { client_name: 'Atlas sign-in check', redirect_uris: redirectUri, scopes: SINGLE_SIGNIN_SCOPE, website: new URL(redirectUri).origin });
  let app = r?.ok ? asApp(await json(r)) : null;
  if (!app) {
    how = 'dynamic-registration';
    r = await post(FEDIZEN_OIDC.register, {
      client_name: 'Atlas sign-in check', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], scope: SINGLE_SIGNIN_SCOPE, token_endpoint_auth_method: 'client_secret_post',
    });
    app = r?.ok ? asApp(await json(r)) : null;
  }
  if (!app) return null;
  let saved = await db.from('fedizen_oauth_apps').upsert({ redirect_uri: redirectUri, ...app, scopes: SINGLE_SIGNIN_SCOPE });
  if (saved.error?.code === '42703') saved = await db.from('fedizen_oauth_apps').upsert({ redirect_uri: redirectUri, ...app });
  if (saved.error) return null;
  return { app, how };
}

export async function startSigninCheck(userId: string, redirectUri: string): Promise<{ url: string; registration: Registration } | { url: null; error: 'registration' | 'storage' }> {
  const client = await clientFor(redirectUri).catch(() => null);
  if (!client) return { url: null, error: 'registration' };
  const state = random(24), verifier = random(48);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const db = await checkDeps.db();
  const { error } = await db.from('fedizen_oauth_states').insert({ state, user_id: userId, code_verifier: verifier, redirect_uri: redirectUri });
  if (error) return { url: null, error: 'storage' };
  const q = new URLSearchParams({
    client_id: client.app.client_id, redirect_uri: redirectUri, response_type: 'code', scope: SINGLE_SIGNIN_SCOPE,
    state, nonce: await nonceFor(verifier), code_challenge: challenge, code_challenge_method: 'S256',
  });
  return { url: `${FEDIZEN_OIDC.authorize}?${q}`, registration: client.how };
}

/** The six questions from the plan, plus what they rest on. Booleans and fixed words only. */
export type SigninCheckAnswers = {
  tokenEndpoint: 'ok' | 'refused' | 'unreachable';
  accessToken: boolean;
  idToken: boolean;
  idTokenCheck: 'valid' | IdTokenProblem | 'absent';
  scopeGranted: 'all' | 'partial' | 'not-stated';
  refreshToken: boolean;
  restVerifyCredentials: boolean;
  restHome: boolean;
  graphqlMe: boolean;
  sameAccountByUsername: boolean | null;
  subIsAccountId: boolean | null;
  matchesConnectedAccount: boolean | null;
  emailInIdToken: boolean;
  emailVerified: boolean | null;
  revoked: boolean;
  sessionMinted: boolean | null;
};

const localName = (v: unknown) => (typeof v === 'string' ? v.replace(/^@/, '').split('@')[0].toLowerCase() : null);

export async function finishSigninCheck(
  userId: string, email: string | null, code: string, state: string,
): Promise<{ ok: true; answers: SigninCheckAnswers } | { ok: false; error: 'expired' | 'client' }> {
  const db = await checkDeps.db();
  const { data: st, error } = await db.from('fedizen_oauth_states').delete().eq('state', state).eq('user_id', userId).select('*').maybeSingle();
  const age = st ? Date.now() - new Date(st.created_at).getTime() : NaN;
  if (error || !st || !String(st.redirect_uri).endsWith(SIGNIN_CHECK_PATH) || !Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) return { ok: false, error: 'expired' };
  const client = await clientFor(st.redirect_uri).catch(() => null);
  if (!client) return { ok: false, error: 'client' };
  const { app } = client;

  const answers: SigninCheckAnswers = {
    tokenEndpoint: 'unreachable', accessToken: false, idToken: false, idTokenCheck: 'absent', scopeGranted: 'not-stated', refreshToken: false,
    restVerifyCredentials: false, restHome: false, graphqlMe: false, sameAccountByUsername: null, subIsAccountId: null,
    matchesConnectedAccount: null, emailInIdToken: false, emailVerified: null, revoked: false, sessionMinted: null,
  };
  const r = await checkDeps.fetch(FEDIZEN_OIDC.token, {
    method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: st.redirect_uri, code_verifier: st.code_verifier, client_id: app.client_id, client_secret: app.client_secret }),
  }).catch(() => null);
  if (!r) return { ok: true, answers };
  const grant = r.ok ? await json(r) : (await r.body?.cancel().catch(() => undefined), null);
  answers.tokenEndpoint = grant ? 'ok' : 'refused';
  if (!grant) return { ok: true, answers };

  const access = typeof grant.access_token === 'string' && grant.access_token.length < 8192 ? grant.access_token : null;
  const idToken = typeof grant.id_token === 'string' ? grant.id_token : null;
  answers.accessToken = !!access;
  answers.idToken = !!idToken;
  answers.refreshToken = typeof grant.refresh_token === 'string' && !!grant.refresh_token;
  if (typeof grant.scope === 'string') {
    const got = new Set(grant.scope.split(/\s+/));
    answers.scopeGranted = ['openid', 'read', 'write', 'follow'].every(s => got.has(s)) ? 'all' : 'partial';
  }
  let claims: { sub: string; preferred_username?: string; email?: string; email_verified?: boolean } | null = null;
  if (idToken) {
    const v = await verifyIdToken(idToken, { clientId: app.client_id, nonce: await nonceFor(st.code_verifier) });
    answers.idTokenCheck = v.ok ? 'valid' : v.problem;
    if (v.ok) claims = v.claims;
  }
  if (claims) {
    answers.emailInIdToken = typeof claims.email === 'string' && !!claims.email;
    answers.emailVerified = typeof claims.email_verified === 'boolean' ? claims.email_verified : null;
  }

  if (access) {
    const bearer = { authorization: `Bearer ${access}`, accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT };
    const get = (path: string) => probeFetch(`${FEDIZEN}${path}`, { headers: bearer, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    const [me, homeOk, gql] = await Promise.all([
      get('/api/v1/accounts/verify_credentials'),
      checkDeps.readHome(access).catch(() => false),
      probeFetch(`${FEDIZEN}/api/graphql`, {
        method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10_000),
        headers: { ...bearer, 'content-type': 'application/json' }, body: JSON.stringify({ query: 'query AtlasSigninCheck { me { accountId } }' }),
      }).catch(() => null),
    ]);
    const account = me?.ok ? await json(me, 65_536) : null;
    answers.restVerifyCredentials = !!account && typeof account.id === 'string';
    answers.restHome = homeOk;
    const g = gql?.ok ? await json(gql) : null;
    const meData = g && typeof g.data === 'object' && g.data ? (g.data as { me?: { accountId?: unknown } }).me : null;
    answers.graphqlMe = typeof meData?.accountId === 'string' && !!meData.accountId;
    if (account && claims) {
      answers.sameAccountByUsername = !!claims.preferred_username && localName(claims.preferred_username) === localName(account.username ?? account.acct);
      answers.subIsAccountId = claims.sub === account.id || (typeof meData?.accountId === 'string' && claims.sub === meData.accountId);
    }
    if (account) {
      const { data: conn } = await db.from('fedizen_connections').select('account_handle').eq('user_id', userId).maybeSingle();
      answers.matchesConnectedAccount = conn?.account_handle ? localName(conn.account_handle) === localName(account.acct ?? account.username) : null;
    }
    // Never keep the check's grant: revoke it now (RFC 7009).
    const revoke = await checkDeps.fetch(`${FEDIZEN}/oauth/revoke`, {
      method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
      body: new URLSearchParams({ token: access, token_type_hint: 'access_token', client_id: app.client_id, client_secret: app.client_secret }),
    }).catch(() => null);
    answers.revoked = !!revoke?.ok;
    await revoke?.body?.cancel().catch(() => undefined);
    if (typeof grant.refresh_token === 'string' && grant.refresh_token) {
      const again = await checkDeps.fetch(`${FEDIZEN}/oauth/revoke`, {
        method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(8000),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
        body: new URLSearchParams({ token: grant.refresh_token, token_type_hint: 'refresh_token', client_id: app.client_id, client_secret: app.client_secret }),
      }).catch(() => null);
      answers.revoked = answers.revoked && !!again?.ok;
      await again?.body?.cancel().catch(() => undefined);
    }
  }
  if (email) answers.sessionMinted = await checkDeps.mintSession(email).catch(() => false);
  console.info('Fedizen single sign-in check', answers);
  return { ok: true, answers };
}
