import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { checkDeps, finishSigninCheck, startSigninCheck, verifiedBonfireSubject } from '../src/lib/fedizen-signin-check.server';
import { forgetFedizenKeys, oidcDeps } from '../src/lib/fedizen-oidc.server';
import { fedizenOAuthStateKey } from '../src/lib/fedizen-oauth-state';

const b64u = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString('base64url');
const part = (v: unknown) => b64u(new TextEncoder().encode(JSON.stringify(v)));
let tables: Record<string, Record<string, unknown>[]>;
function from(table: string) {
  const filters: [string, unknown][] = [];
  const suffixes: [string,string][] = [];
  const exclusions: [string,unknown][] = [];
  let del = false;
  const rows = () => tables[table].filter(r => filters.every(([k,v]) => r[k] === v) &&
    suffixes.every(([k,v]) => typeof r[k] === 'string' && (r[k] as string).endsWith(v)) && exclusions.every(([k,v]) => r[k] !== v));
  const remove = (found: Record<string,unknown>[]) => { tables[table] = tables[table].filter(r => !found.includes(r)); };
  const api = {
    select: () => api,
    delete: () => { del = true; return api; },
    eq: (k: string,v: unknown) => { filters.push([k,v]); return api; },
    like: (k: string,v: string) => { suffixes.push([k,v.slice(1)]); return api; },
    neq: (k: string,v: unknown) => { exclusions.push([k,v]); return api; },
    limit: (_n: number) => api,
    maybeSingle: async () => {
      const found = rows()[0] ?? null;
      if (del && found) remove([found]);
      return { data:found,error:null };
    },
    then: (resolve: (value: {error: null}) => unknown) => { if (del) remove(rows()); return Promise.resolve(resolve({error:null})); },
    upsert: async (row: Record<string,unknown>) => { tables[table] = tables[table].filter(r => r.redirect_uri !== row.redirect_uri).concat(row); return {error:null}; },
    insert: async (row: Record<string,unknown>) => { tables[table].push({created_at:new Date().toISOString(),...row}); return {error:null}; },
  };
  return api;
}

const ACCESS='ACCESS-SECRET-123', REFRESH='REFRESH-SECRET-456', CLIENT='CLIENT-SECRET-789';
const REDIRECT='https://atlas-staging.example.org/fedizen-sign-in-check';
const SESSION='11111111-1111-4111-8111-111111111111', OTHER_SESSION='22222222-2222-4222-8222-222222222222';
let calls: {url:string;init?:RequestInit}[];
let tokenReply: () => Promise<Record<string,unknown>>;
let signing: CryptoKeyPair, pub: JsonWebKey;
let homeCalls: number;
const realFetch=checkDeps.fetch, realDb=checkDeps.db, realSubject=checkDeps.expectedSubject, realHome=checkDeps.readHome, realOidcFetch=oidcDeps.fetch;
beforeEach(async () => {
  tables={fedizen_oauth_apps:[],fedizen_oauth_states:[],fedizen_connections:[{user_id:'u1',account_handle:'ann@fedizen.net'}]};
  calls=[]; homeCalls=0; forgetFedizenKeys();
  signing=(await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify'])) as CryptoKeyPair;
  pub={...(await crypto.subtle.exportKey('jwk',signing.publicKey)),kid:'k1',alg:'ES256'} as JsonWebKey;
  oidcDeps.fetch=async()=>new Response(JSON.stringify({keys:[pub]}));
  checkDeps.db=(async()=>({from})) as unknown as typeof checkDeps.db;
  checkDeps.expectedSubject=async owner => owner === 'u1' ? 'acct-1' : null;
  checkDeps.readHome=async t => { homeCalls++; return t===ACCESS; };
  tokenReply=async()=>({});
  checkDeps.fetch=async(url,init)=>{
    calls.push({url,init});
    if(url.endsWith('/api/v1/apps')) return new Response(JSON.stringify({client_id:'cid',client_secret:CLIENT}));
    if(url.endsWith('/openid/token')) return new Response(JSON.stringify(await tokenReply()));
    if(url.endsWith('/openid/userinfo')) return new Response(JSON.stringify({sub:'acct-1'}));
    if(url.endsWith('/api/v1/accounts/verify_credentials')) return new Response(JSON.stringify({id:'acct-1',username:'ann',acct:'ann'}));
    if(url.endsWith('/api/graphql')) return new Response(JSON.stringify({data:{me:{accountId:'acct-1'}}}));
    if(url.endsWith('/oauth/revoke')) return new Response('{}');
    return new Response(null,{status:404});
  };
});
afterEach(()=>{checkDeps.readHome=realHome;checkDeps.fetch=realFetch;checkDeps.db=realDb;checkDeps.expectedSubject=realSubject;oidcDeps.fetch=realOidcFetch;});

async function idToken(claims: Record<string,unknown>) {
  const data=`${part({alg:'ES256',kid:'k1'})}.${part(claims)}`;
  const sig=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},signing.privateKey,new TextEncoder().encode(data));
  return `${data}.${b64u(sig)}`;
}
async function start() {
  const r=await startSigninCheck('u1',REDIRECT,SESSION);
  expect(r.url).toBeTruthy();
  const u=new URL(r.url!);
  return {u,state:u.searchParams.get('state')!,nonce:u.searchParams.get('nonce')!};
}
const claims=(nonce:string,extra:Record<string,unknown>={})=>({iss:'https://fedizen.net',aud:'cid',sub:'acct-1',preferred_username:'ann',email:'private@example.org',email_verified:true,exp:Math.floor(Date.now()/1000)+300,iat:Math.floor(Date.now()/1000),nonce,...extra});
const grant=async(nonce:string,extra:Record<string,unknown>={})=>({access_token:ACCESS,refresh_token:REFRESH,scope:'openid profile email read write follow',token_type:'Bearer',id_token:await idToken(claims(nonce,extra))});
const finish=(state:string)=>finishSigninCheck('u1',SESSION,'code',state);
const revokes=()=>calls.filter(c=>c.url.endsWith('/oauth/revoke')).map(c=>String(c.init?.body));

describe('Single-step sign-in check',()=>{
  test('one consent uses PKCE+nonce and persists only a session-bound check state; Connect state untouched',async()=>{
    const connectKey=await fedizenOAuthStateKey('connect','u1',SESSION,'normal');
    tables.fedizen_oauth_states.push({state:connectKey,user_id:'u1',redirect_uri:'https://atlas-staging.example.org/fedizen/callback'});
    const {u,state}=await start();
    expect(u.origin+u.pathname).toBe('https://fedizen.net/openid/authorize');
    expect(u.searchParams.get('scope')).toBe('openid profile email read write follow');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('nonce')).toBeTruthy();
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(u.href).not.toContain(CLIENT);
    expect(tables.fedizen_oauth_states).toHaveLength(2);
    expect(tables.fedizen_oauth_states.some(r=>r.state===state)).toBe(false);
    expect(tables.fedizen_oauth_states.some(r=>r.state===connectKey)).toBe(true);
    expect(await startSigninCheck('u2',REDIRECT,SESSION)).toEqual({url:null,error:'identity'});
  });
  test('verified subject and resource identity, all explicit scopes, only redacted evidence, both tokens revoked',async()=>{
    const {state,nonce}=await start();tokenReply=()=>grant(nonce);
    const logs:unknown[]=[];const spy=spyOn(console,'info').mockImplementation((...a:unknown[])=>{logs.push(a);});
    const out=await finish(state);spy.mockRestore();
    expect(out.ok).toBe(true);
    if(!out.ok)return;
    expect(out.answers).toEqual({
      tokenEndpoint:'ok',accessToken:true,bearerToken:true,idToken:true,idTokenCheck:'valid',scopeGranted:'all',refreshToken:true,
      matchesSignedInSubject:true,userInfoSubjectMatches:true,restVerifyCredentials:true,restHome:true,graphqlMe:true,
      sameAccountByUsername:true,subMatchesRestAccountId:true,subMatchesGraphqlAccountId:true,restAndGraphqlSameId:true,
      matchesConnectedAccount:true,emailInIdToken:true,emailVerified:true,refreshCleanup:'accepted',accessCleanup:'accepted',revoked:true,
    });
    expect(homeCalls).toBe(1);
    expect(revokes().some(b=>b.includes(ACCESS))).toBe(true);expect(revokes().some(b=>b.includes(REFRESH))).toBe(true);
    const seen=JSON.stringify([out,logs]);
    for(const secret of [ACCESS,REFRESH,CLIENT,'private@example.org','ann','acct-1'])expect(seen).not.toContain(secret);
    expect(await finish(state)).toEqual({ok:false,error:'expired'});
  });
  test('rejects another owner, same-owner replacement session, and ordinary Connect state without consuming them',async()=>{
    const {state}=await start();
    expect(await finishSigninCheck('u2',SESSION,'c',state)).toEqual({ok:false,error:'expired'});
    expect(await finishSigninCheck('u1',OTHER_SESSION,'c',state)).toEqual({ok:false,error:'expired'});
    const connectKey=await fedizenOAuthStateKey('connect','u1',SESSION,'normal');
    tables.fedizen_oauth_states.push({state:connectKey,user_id:'u1',code_verifier:'v',redirect_uri:'https://atlas-staging.example.org/fedizen/callback',created_at:new Date().toISOString()});
    expect(await finish('normal')).toEqual({ok:false,error:'expired'});
    expect(tables.fedizen_oauth_states).toHaveLength(2);
    expect(calls.some(c=>c.url.endsWith('/openid/token'))).toBe(false);
  });
  test('refresh rejection still cleans access and never retries permanent errors',async()=>{
    const {state,nonce}=await start();tokenReply=()=>grant(nonce);
    const base=checkDeps.fetch;const order:string[]=[];
    checkDeps.fetch=async(url,init)=>{
      if(!url.endsWith('/oauth/revoke'))return base(url,init);
      const hint=new URLSearchParams(String(init?.body)).get('token_type_hint')!;
      order.push(hint);
      return new Response(null,{status:hint==='refresh_token'?400:200});
    };
    const out=await finish(state);
    expect(order).toEqual(['refresh_token','access_token']);
    expect(out.ok&&out.answers).toMatchObject({refreshCleanup:'rejected',accessCleanup:'accepted',revoked:false});
  });
  test('one transient retry, no immediate retry on provider throttling',async()=>{
    const {state,nonce}=await start();tokenReply=()=>grant(nonce);
    const base=checkDeps.fetch;let n=0;
    checkDeps.fetch=async(url,init)=>url.endsWith('/oauth/revoke')
      ?new Response(null,{status:[503,200,429][n++]!}):base(url,init);
    const out=await finish(state);
    expect(n).toBe(3);
    expect(out.ok&&out.answers).toMatchObject({refreshCleanup:'accepted on retry',accessCleanup:'rate limited',revoked:false});
  });
  test('forged ID token and valid different subject cannot read resource metadata or Home; both revoke',async()=>{
    const first=await start();tokenReply=()=>grant('wrong');
    let out=await finish(first.state);
    expect(out.ok&&out.answers.idTokenCheck).toBe('nonce');expect(out.ok&&out.answers.revoked).toBe(true);
    const second=await start();tokenReply=()=>grant(second.nonce,{sub:'acct-2'});
    out=await finish(second.state);
    expect(out.ok&&out.answers.matchesSignedInSubject).toBe(false);expect(out.ok&&out.answers.revoked).toBe(true);
    expect(calls.some(c=>c.url.endsWith('/openid/userinfo')||c.url.endsWith('/api/v1/accounts/verify_credentials'))).toBe(false);
    expect(homeCalls).toBe(0);expect(revokes()).toHaveLength(4);
  });
  test('a mismatching UserInfo subject refuses Home despite an equal REST identifier',async()=>{
    const base=checkDeps.fetch;checkDeps.fetch=async(url,init)=>url.endsWith('/openid/userinfo')?new Response(JSON.stringify({sub:'other'})):base(url,init);
    const {state,nonce}=await start();tokenReply=()=>grant(nonce);
    const out=await finish(state);
    expect(out.ok&&out.answers.userInfoSubjectMatches).toBe(false);
    expect(out.ok&&out.answers.subMatchesRestAccountId).toBe(true);
    expect(out.ok&&out.answers.restHome).toBe(false);
    expect(homeCalls).toBe(0);expect(revokes()).toHaveLength(2);
  });
  test('Home counts only when schema-checked read accepts it; scope omissions are not elevated',async()=>{
    checkDeps.readHome=async()=>false;
    const {state,nonce}=await start();tokenReply=async()=>({...await grant(nonce),scope:'openid read write follow'});
    const out=await finish(state);
    expect(out.ok&&out.answers.restHome).toBe(false);expect(out.ok&&out.answers.restVerifyCredentials).toBe(true);
    expect(out.ok&&out.answers.scopeGranted).toBe('partial');
  });
  test('refresh-only or missing ID token still gets cleanup; no Home request',async()=>{
    const {state}=await start();tokenReply=async()=>({refresh_token:REFRESH});
    const out=await finish(state);
    expect(out.ok&&out.answers.refreshToken).toBe(true);expect(out.ok&&out.answers.revoked).toBe(true);
    expect(revokes()).toHaveLength(1);expect(revokes()[0]).toContain('refresh_token');expect(homeCalls).toBe(0);
  });
  test('callback never registers a replacement client and requires trusted identity',async()=>{
    const {state}=await start();tables.fedizen_oauth_apps=[];
    expect(await finish(state)).toEqual({ok:false,error:'client'});
    expect(calls.filter(c=>c.url.endsWith('/api/v1/apps'))).toHaveLength(1);
  });
  test('rejects a diagnostic OAuth client already used by a durable grant or another callback',async()=>{
    tables.fedizen_connections[0].client_id='cid';
    expect(await startSigninCheck('u1',REDIRECT,SESSION)).toEqual({url:null,error:'registration'});
    delete tables.fedizen_connections[0].client_id;
    tables.fedizen_oauth_apps.push({redirect_uri:'https://atlas-staging.example.org/fedizen/callback',client_id:'cid',client_secret:CLIENT});
    expect(await startSigninCheck('u1',REDIRECT,SESSION)).toEqual({url:null,error:'registration'});
    expect(revokes()).toHaveLength(0);
  });
  test('provider-only stable subject must be present, exact issuer and unambiguous',()=>{
    const i={provider:'custom:app-oidc',identity_data:{iss:'https://fedizen.net',sub:'acct-1'}};
    expect(verifiedBonfireSubject([i])).toBe('acct-1');
    expect(verifiedBonfireSubject([i,i])).toBeNull();
    expect(verifiedBonfireSubject([{...i,provider:'email'}])).toBeNull();
    expect(verifiedBonfireSubject([{...i,identity_data:{iss:'https://other.example',sub:'acct-1'}}])).toBeNull();
  });
  test('when /api/v1/apps refuses, dynamic registration is tried; subsequent checks reuse it',async()=>{
    const base=checkDeps.fetch;checkDeps.fetch=async(url,init)=>{
      if(url.endsWith('/api/v1/apps'))return new Response(null,{status:422});
      if(url.endsWith('/openid/register')){calls.push({url,init});return new Response(JSON.stringify({client_id:'dyn',client_secret:CLIENT}),{status:201});}
      return base(url,init);
    };
    expect(await startSigninCheck('u1',REDIRECT,SESSION)).toMatchObject({registration:'dynamic-registration'});
    expect(JSON.parse(String(calls.find(c=>c.url.endsWith('/openid/register'))!.init!.body))).toMatchObject({redirect_uris:[REDIRECT],token_endpoint_auth_method:'client_secret_post'});
    expect(await startSigninCheck('u1',REDIRECT,SESSION)).toMatchObject({registration:'stored'});
  });
});
