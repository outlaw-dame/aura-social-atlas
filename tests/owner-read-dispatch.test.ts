import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { requestBonfireGraphQL } from '../src/lib/bonfire-graphql.server';
import { fedizenGet } from '../src/lib/fedizen.server';
import { ownerPersonalRead } from '../src/lib/owner-personal-read.server';
import { withOwnerReadDispatch } from '../src/lib/owner-read-dispatch.server';
import { beginOwnerReadBatch } from '../src/lib/fedizen-owner-batch-witness.server';
import { resetRateLimitState } from '../src/lib/fedizen-rate-limit';
import { fedizenReadBudget } from '../src/lib/fedizen-read-budget';
const A='11111111-1111-4111-8111-111111111111', B='22222222-2222-4222-8222-222222222222';
const G1='33333333-3333-4333-8333-333333333333',G2='44444444-4444-4444-8444-444444444444';
const token='synthetic-dispatch-owner';
const grant=(generation=G1)=>({access_token:token,cache_generation:generation});
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {resolve,promise};};
const originalFetch=globalThis.fetch;
beforeEach(resetRateLimitState);
afterEach(()=>{globalThis.fetch=originalFetch;resetRateLimitState();});
const response=()=>new Response('[]',{status:200,headers:{'content-type':'application/json'}});

describe('original grant at actual private REST dispatch',()=>{
  test('revocation after preflight but before delayed dispatch sends zero provider bytes',async()=>{
    let live=true,egress=0;
    globalThis.fetch=(async()=>{egress++;return response();}) as typeof fetch;
    const began=deferred(), release=deferred();
    const read=ownerPersonalRead(A,grant(),async()=>{
      began.resolve();await release.promise;
      return fedizenGet(token,'/api/v1/timelines/home?limit=20');
    },(o,g)=>beginOwnerReadBatch(o,g,async()=>live,true));
    await began.promise;live=false;release.resolve();
    expect(await read).toEqual({ok:false});
    expect(egress).toBe(0);
  });
  test('queued read rechecks original grant after admission while another replica withdraws',async()=>{
    let live=true,started=0;
    const release=deferred();
    globalThis.fetch=(async()=>{started++;await release.promise;return response();}) as typeof fetch;
    const batch=await beginOwnerReadBatch(A,grant(),async()=>live,true);
    const pending=withOwnerReadDispatch(A,grant(),batch!,async()=>Promise.all(
      Array.from({length:5},(_,i)=>fedizenGet(token,'/api/v1/accounts/relationships?id%5B%5D=g'+i))));
    try{
      for(let i=0;i<100&&fedizenReadBudget.snapshot.waiting===0;i++)await new Promise(r=>setTimeout(r,5));
      expect(fedizenReadBudget.snapshot.waiting).toBe(1);
      expect(started).toBe(4);
      live=false;release.resolve();
      const results=await pending;
      expect(results[4]?.status).toBe(401);
      expect(started).toBe(4);
    }finally{release.resolve();}
  });
  test('same-bearer new generation and different owner never join an older in-flight read',async()=>{
    let started=0;
    const first=deferred(), release=deferred();
    globalThis.fetch=(async()=>{const n=++started;if(n===1){first.resolve();await release.promise;}return response();}) as typeof fetch;
    const begin=(o:string,g:ReturnType<typeof grant>)=>beginOwnerReadBatch(o,g,async()=>true,true);
    const run=(o:string,g:ReturnType<typeof grant>)=>ownerPersonalRead(o,g,()=>fedizenGet(token,'/api/v1/timelines/home?limit=20'),begin);
    const old=run(A,grant());
    try{
      await first.promise;
      expect((await run(A,grant(G2))).ok).toBe(true);
      expect((await run(B,grant())).ok).toBe(true);
      expect(started).toBe(3);
    }finally{release.resolve();await old;}
  });
  test('detached work after scope closes and mismatched bearer cannot dispatch',async()=>{
    let calls=0;globalThis.fetch=(async()=>{calls++;return response();}) as typeof fetch;
    const gate=deferred();
    const authority=await beginOwnerReadBatch(A,grant(),async()=>true,true);
    let detached!:ReturnType<typeof fedizenGet>;
    await withOwnerReadDispatch(A,grant(),authority!,async()=>{
      detached=gate.promise.then(()=>fedizenGet(token,'/api/v1/timelines/home?limit=20'));
      expect((await fedizenGet('different-token','/api/v1/timelines/home?limit=20')).status).toBe(401);
    });
    gate.resolve();
    expect((await detached).status).toBe(401);
    expect(calls).toBe(0);
  });
  test('native GraphQL query denied at dispatch after grant withdrawal',async()=>{
    let live=true,calls=0;
    const authority=await beginOwnerReadBatch(A,grant(),async()=>live,true);
    live=false;
    await expect(withOwnerReadDispatch(A,grant(),authority!,()=>requestBonfireGraphQL({
      document:'query { me { id } }',operation:'query',accessToken:token,
      validate:v=>v,fetchImpl:(async()=>{calls++;return new Response('{"data":{}}');}) as typeof fetch,
    }))).rejects.toMatchObject({kind:'http',status:401});
    expect(calls).toBe(0);
  });

  test('native GraphQL retry after canonical withdrawal never dispatches a second attempt',async()=>{
    let live=true,calls=0,waits=0;
    const authority=await beginOwnerReadBatch(A,grant(),async()=>live,true);
    await expect(withOwnerReadDispatch(A,grant(),authority!,()=>requestBonfireGraphQL({
      document:'query { me { id } }',operation:'query',accessToken:token,
      validate:v=>v,
      fetchImpl:(async()=>{calls++;return new Response(null,{status:503});}) as typeof fetch,
      waitImpl:async()=>{waits++;live=false;},
    }))).rejects.toMatchObject({kind:'http',status:401});
    expect(calls).toBe(1);
    expect(waits).toBe(1);
  });

});
