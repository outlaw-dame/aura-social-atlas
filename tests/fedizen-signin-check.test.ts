import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { checkDeps, finishSigninCheck, startSigninCheck } from '../src/lib/fedizen-signin-check.server';
import { forgetFedizenKeys, oidcDeps } from '../src/lib/fedizen-oidc.server';

const b64u = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString('base64url');
const part = (v: unknown) => b64u(new TextEncoder().encode(JSON.stringify(v)));

/* In-memory stand-ins for the three tables the check touches. */
let tables: Record<string, Record<string, unknown>[]>;
function from(table: string) {
  const filters: [string, unknown][] = [];
  let del = false;
  const rows = () => tables[table].filter(r => filters.every(([k, v]) => r[k] === v));
  const api = {
    select: () => api,
    delete: () => { del = true; return api; },
    eq: (k: string, v: unknown) => { filters.push([k, v]); return api; },
    maybeSingle: async () => {
      const found = rows()[0] ?? null;
      if (del && found) tables[table] = tables[table].filter(r => r !== found);
      return { data: found, error: null };
    },
    upsert: async (row: Record<string, unknown>) => { tables[table] = tables[table].filter(r => r.redirect_uri !== row.redirect_uri).concat(row); return { error: null }; },
    insert: async (row: Record<string, unknown>) => { tables[table].push({ created_at: new Date().toISOString(), ...row }); return { error: null }; },
  };
  return api;
}

const SECRET_ACCESS = 'ACCESS-SECRET-123', SECRET_REFRESH = 'REFRESH-SECRET-456', CLIENT_SECRET = 'CLIENT-SECRET-789';
const REDIRECT = 'https://atlas-staging.example.org/fedizen-sign-in-check';
let calls: { url: string; init?: RequestInit }[];
let tokenReply: () => Promise<Record<string, unknown>>;
let signing: CryptoKeyPair;
let pub: JsonWebKey;
const realFetch = checkDeps.fetch, realDb = checkDeps.db, realMint = checkDeps.mintSession, realHome = checkDeps.readHome, realOidcFetch = oidcDeps.fetch;

beforeEach(async () => {
  tables = { fedizen_oauth_apps: [], fedizen_oauth_states: [], fedizen_connections: [{ user_id: 'u1', account_handle: 'ann@fedizen.net' }] };
  calls = [];
  forgetFedizenKeys();
  signing = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  pub = { ...(await crypto.subtle.exportKey('jwk', signing.publicKey)), kid: 'k1', alg: 'ES256' } as JsonWebKey;
  oidcDeps.fetch = async () => new Response(JSON.stringify({ keys: [pub] }));
  checkDeps.db = (async () => ({ from })) as unknown as typeof checkDeps.db;
  checkDeps.mintSession = async () => true;
  checkDeps.readHome = async token => token === SECRET_ACCESS;
  tokenReply = async () => ({});
  checkDeps.fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/api/v1/apps')) return new Response(JSON.stringify({ client_id: 'cid', client_secret: CLIENT_SECRET }));
    if (url.endsWith('/openid/token')) return new Response(JSON.stringify(await tokenReply()));
    if (url.endsWith('/api/v1/accounts/verify_credentials')) return new Response(JSON.stringify({ id: 'acct-1', username: 'ann', acct: 'ann' }));
    if (url.endsWith('/api/graphql')) return new Response(JSON.stringify({ data: { me: { accountId: 'acct-1' } } }));
    if (url.endsWith('/oauth/revoke')) return new Response('{}');
    return new Response(null, { status: 404 });
  };
});
afterEach(() => { checkDeps.readHome = realHome; checkDeps.fetch = realFetch; checkDeps.db = realDb; checkDeps.mintSession = realMint; oidcDeps.fetch = realOidcFetch; });

async function idToken(claims: Record<string, unknown>) {
  const data = `${part({ alg: 'ES256', kid: 'k1' })}.${part(claims)}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signing.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64u(sig)}`;
}

describe('Single-step sign-in check', () => {
  test('one consent: start asks for identity and API scopes with PKCE and a nonce', async () => {
    const r = await startSigninCheck('u1', REDIRECT);
    expect(r.url).toBeTruthy();
    const u = new URL(r.url!);
    expect(u.origin + u.pathname).toBe('https://fedizen.net/openid/authorize');
    expect(u.searchParams.get('scope')).toBe('openid profile email read write follow');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('nonce')).toBeTruthy();
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(r.url).not.toContain(CLIENT_SECRET);
    expect(tables.fedizen_oauth_states).toHaveLength(1);
  });

  test('answers every question, revokes the grant, and nothing secret is returned or logged', async () => {
    const r = await startSigninCheck('u1', REDIRECT);
    const u = new URL(r.url!);
    const state = u.searchParams.get('state')!, nonce = u.searchParams.get('nonce')!;
    const now = Math.floor(Date.now() / 1000);
    tokenReply = async () => ({
      access_token: SECRET_ACCESS, refresh_token: SECRET_REFRESH, scope: 'openid profile email read write follow', token_type: 'Bearer',
      id_token: await idToken({ iss: 'https://fedizen.net', aud: 'cid', sub: 'acct-1', preferred_username: 'ann', email: 'private@example.org', email_verified: true, exp: now + 300, iat: now, nonce }),
    });
    const logs: unknown[] = [];
    const spy = spyOn(console, 'info').mockImplementation((...a: unknown[]) => { logs.push(a); });
    const out = await finishSigninCheck('u1', 'private@example.org', 'the-code', state);
    spy.mockRestore();
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.answers).toEqual({
      tokenEndpoint: 'ok', accessToken: true, idToken: true, idTokenCheck: 'valid', scopeGranted: 'all', refreshToken: true,
      restVerifyCredentials: true, restHome: true, graphqlMe: true, sameAccountByUsername: true, subIsAccountId: true,
      matchesConnectedAccount: true, emailInIdToken: true, emailVerified: true, revoked: true, sessionMinted: true,
    });
    const revokes = calls.filter(c => c.url.endsWith('/oauth/revoke')).map(c => String(c.init?.body));
    expect(revokes.some(b => b.includes(SECRET_ACCESS))).toBe(true);
    expect(revokes.some(b => b.includes(SECRET_REFRESH))).toBe(true);
    const seen = JSON.stringify([out, logs]);
    for (const s of [SECRET_ACCESS, SECRET_REFRESH, CLIENT_SECRET, 'private@example.org', 'ann', 'acct-1']) expect(seen).not.toContain(s);
    // Single use: the same state can't run twice.
    expect(await finishSigninCheck('u1', null, 'the-code', state)).toEqual({ ok: false, error: 'expired' });
  });

  test("another account's state, or one from the ordinary Connect callback, is refused", async () => {
    const r = await startSigninCheck('u1', REDIRECT);
    const state = new URL(r.url!).searchParams.get('state')!;
    expect(await finishSigninCheck('u2', null, 'c', state)).toEqual({ ok: false, error: 'expired' });
    tables.fedizen_oauth_states.push({ state: 's2', user_id: 'u1', code_verifier: 'v', redirect_uri: 'https://x.example.org/fedizen/callback', created_at: new Date().toISOString() });
    expect(await finishSigninCheck('u1', null, 'c', 's2')).toEqual({ ok: false, error: 'expired' });
  });

  test('a token reply with no ID token, or a forged one, says so', async () => {
    const r = await startSigninCheck('u1', REDIRECT);
    const state = new URL(r.url!).searchParams.get('state')!;
    const now = Math.floor(Date.now() / 1000);
    tokenReply = async () => ({ access_token: SECRET_ACCESS, id_token: await idToken({ iss: 'https://fedizen.net', aud: 'cid', sub: 'acct-1', exp: now + 300, nonce: 'wrong' }) });
    const out = await finishSigninCheck('u1', null, 'c', state);
    expect(out.ok && out.answers.idTokenCheck).toBe('nonce');
    expect(out.ok && out.answers.sameAccountByUsername).toBeNull();
    expect(out.ok && out.answers.sessionMinted).toBeNull();
    expect(out.ok && out.answers.revoked).toBe(true);
  });

  test("Home counts only when Atlas's own schema-checked read accepts it", async () => {
    checkDeps.readHome = async () => false;
    const r = await startSigninCheck('u1', REDIRECT);
    const state = new URL(r.url!).searchParams.get('state')!;
    tokenReply = async () => ({ access_token: SECRET_ACCESS });
    const out = await finishSigninCheck('u1', null, 'c', state);
    expect(out.ok && out.answers.restHome).toBe(false);
    expect(out.ok && out.answers.restVerifyCredentials).toBe(true);
  });

  test('when /api/v1/apps refuses, RFC 7591 registration is tried', async () => {
    const base = checkDeps.fetch;
    checkDeps.fetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/v1/apps')) return new Response(null, { status: 422 });
      if (url.endsWith('/openid/register')) { calls.push({ url, init }); return new Response(JSON.stringify({ client_id: 'dyn', client_secret: CLIENT_SECRET }), { status: 201 }); }
      return base(url, init);
    };
    const r = await startSigninCheck('u1', REDIRECT);
    expect(r).toMatchObject({ registration: 'dynamic-registration' });
    expect(JSON.parse(String(calls.find(c => c.url.endsWith('/openid/register'))!.init!.body))).toMatchObject({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_post' });
    expect((await startSigninCheck('u1', REDIRECT))).toMatchObject({ registration: 'stored' });
  });
});
