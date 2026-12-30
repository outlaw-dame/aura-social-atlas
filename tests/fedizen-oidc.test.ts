import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { forgetFedizenKeys, nonceFor, oidcDeps, verifyIdToken } from '../src/lib/fedizen-oidc.server';

const b64u = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString('base64url');
const part = (v: unknown) => b64u(new TextEncoder().encode(JSON.stringify(v)));

type Signer = { jwk: JsonWebKey & { kid: string; alg: string }; sign: (header: object, claims: object) => Promise<string> };
async function signer(alg: 'RS256' | 'ES256', kid: string): Promise<Signer> {
  const params = alg === 'RS256'
    ? { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }
    : { name: 'ECDSA', namedCurve: 'P-256' };
  const pair = (await crypto.subtle.generateKey(params, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return {
    jwk: { ...pub, kid, alg },
    sign: async (header, claims) => {
      const data = `${part({ alg, kid, ...header })}.${part(claims)}`;
      const sig = await crypto.subtle.sign(alg === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(data));
      return `${data}.${b64u(sig)}`;
    },
  };
}

const NOW = 1_800_000_000_000;
let keys: JsonWebKey[] = [];
let jwksCalls = 0;
const realFetch = oidcDeps.fetch, realNow = oidcDeps.now;
beforeEach(() => {
  forgetFedizenKeys();
  jwksCalls = 0;
  oidcDeps.now = () => NOW;
  oidcDeps.fetch = async () => { jwksCalls++; return new Response(JSON.stringify({ keys })); };
});
afterEach(() => { oidcDeps.fetch = realFetch; oidcDeps.now = realNow; });

const good = (nonce: string) => ({ iss: 'https://fedizen.net', aud: 'atlas-client', sub: 'acct-1', preferred_username: 'ann', exp: NOW / 1000 + 300, iat: NOW / 1000, nonce });

describe('Fedizen ID tokens', () => {
  test('RS256 and ES256 tokens from a published key verify', async () => {
    const rsa = await signer('RS256', 'r1'), ec = await signer('ES256', 'e1');
    keys = [rsa.jwk, ec.jwk];
    const nonce = await nonceFor('verifier-1');
    for (const s of [rsa, ec]) {
      const r = await verifyIdToken(await s.sign({}, good(nonce)), { clientId: 'atlas-client', nonce });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.claims.sub).toBe('acct-1');
    }
  });

  test('every claim check refuses', async () => {
    const s = await signer('RS256', 'r1');
    keys = [s.jwk];
    const nonce = await nonceFor('v');
    const check = async (claims: object) => verifyIdToken(await s.sign({}, claims), { clientId: 'atlas-client', nonce });
    expect(await check({ ...good(nonce), iss: 'https://evil.example' })).toEqual({ ok: false, problem: 'issuer' });
    expect(await check({ ...good(nonce), aud: 'someone-else' })).toEqual({ ok: false, problem: 'audience' });
    expect(await check({ ...good(nonce), aud: ['atlas-client', 'x'] })).toEqual({ ok: false, problem: 'azp' });
    expect((await check({ ...good(nonce), aud: ['atlas-client', 'x'], azp: 'atlas-client' })).ok).toBe(true);
    expect(await check({ ...good(nonce), exp: NOW / 1000 - 61 })).toEqual({ ok: false, problem: 'expired' });
    expect(await check({ ...good(nonce), iat: NOW / 1000 + 301 })).toEqual({ ok: false, problem: 'issued-in-future' });
    expect(await check({ ...good(nonce), nonce: 'other' })).toEqual({ ok: false, problem: 'nonce' });
    expect(await check({ ...good(nonce), sub: '' })).toEqual({ ok: false, problem: 'no-subject' });
  });

  test('rejects invalid authorized party, missing issue time, premature token and wrong access token hash', async () => {
    const s = await signer('ES256','e1'); keys = [s.jwk];
    const nonce = await nonceFor('v'), base = good(nonce);
    const verify = async (claims: object, accessToken?: string) => verifyIdToken(await s.sign({}, claims), { clientId:'atlas-client', nonce, accessToken });
    expect(await verify({...base, azp:'other'})).toEqual({ok:false,problem:'azp'});
    expect(await verify({...base, iat:undefined})).toEqual({ok:false,problem:'issued-at'});
    expect(await verify({...base, nbf: NOW/1000+61})).toEqual({ok:false,problem:'not-yet-valid'});
    const access = 'access-fixture';
    const hash = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(access))).slice(0,16));
    expect((await verify({...base,at_hash:hash},access)).ok).toBe(true);
    expect(await verify({...base,at_hash:hash},'wrong')).toEqual({ok:false,problem:'access-token-hash'});
  });

  test('a token signed by another key, an unknown alg or a tampered body is refused', async () => {
    const published = await signer('RS256', 'r1'), stranger = await signer('RS256', 'r1');
    keys = [published.jwk];
    const nonce = await nonceFor('v');
    expect(await verifyIdToken(await stranger.sign({}, good(nonce)), { clientId: 'atlas-client', nonce })).toEqual({ ok: false, problem: 'bad-signature' });
    const t = await published.sign({}, good(nonce));
    const [h, , sig] = t.split('.');
    expect(await verifyIdToken(`${h}.${part({ ...good(nonce), sub: 'acct-2' })}.${sig}`, { clientId: 'atlas-client', nonce })).toEqual({ ok: false, problem: 'bad-signature' });
    expect(await verifyIdToken(`${part({ alg: 'none' })}.${part(good(nonce))}.`, { clientId: 'atlas-client', nonce })).toEqual({ ok: false, problem: 'unsupported-alg' });
    expect(await verifyIdToken(`${part({ alg: 'HS256', kid: 'r1' })}.${part(good(nonce))}.x`, { clientId: 'atlas-client', nonce })).toEqual({ ok: false, problem: 'unsupported-alg' });
    expect(await verifyIdToken('not-a-jwt', { clientId: 'atlas-client', nonce })).toEqual({ ok: false, problem: 'malformed' });
  });

  test('an unknown kid fetches the keys again once (rotation), then gives up', async () => {
    const old = await signer('ES256', 'old'), fresh = await signer('ES256', 'new');
    keys = [old.jwk];
    const nonce = await nonceFor('v');
    expect((await verifyIdToken(await old.sign({}, good(nonce)), { clientId: 'atlas-client', nonce })).ok).toBe(true);
    keys = [old.jwk, fresh.jwk];
    expect((await verifyIdToken(await fresh.sign({}, good(nonce)), { clientId: 'atlas-client', nonce })).ok).toBe(true);
    expect(jwksCalls).toBe(2);
    const gone = await signer('ES256', 'gone');
    expect(await verifyIdToken(await gone.sign({}, good(nonce)), { clientId: 'atlas-client', nonce })).toEqual({ ok: false, problem: 'unknown-key' });
  });

  test('the nonce comes from the verifier and differs per sign-in', async () => {
    expect(await nonceFor('a')).toBe(await nonceFor('a'));
    expect(await nonceFor('a')).not.toBe(await nonceFor('b'));
    expect(await nonceFor('a')).not.toContain('a=');
  });
});
