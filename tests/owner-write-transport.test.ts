import {afterEach,beforeEach,describe,expect,test} from 'bun:test';
import {fedizenSend,fedizenUpload} from '../src/lib/fedizen.server';
import {requestBonfireGraphQL} from '../src/lib/bonfire-graphql.server';
import {accountKey,noteRateLimited,resetRateLimitState} from '../src/lib/fedizen-rate-limit';

const realFetch=globalThis.fetch;
beforeEach(resetRateLimitState);
afterEach(()=>{globalThis.fetch=realFetch;resetRateLimitState();});

describe('actual transport last-mile owner-grant write admission',()=>{
  test('REST denies a revoked grant after budget admission: zero HTTP mutation bytes',async()=>{
    let requests=0,checks=0;
    globalThis.fetch=(async()=>{requests++;return new Response('{}');}) as typeof fetch;
    const result=await fedizenSend('rest-dispatch-denied','POST','/api/v1/statuses/01ABC/bookmark',undefined,async()=>{
      checks++;return false;
    });
    expect(result).toEqual({status:401,data:null});
    expect(checks).toBe(1);
    expect(requests).toBe(0);
  });

  test('REST grant validation errors fail closed, do not log token or retry',async()=>{
    let requests=0;
    globalThis.fetch=(async()=>{requests++;return new Response('{}');}) as typeof fetch;
    const result=await fedizenSend('rest-dispatch-throws','POST','/api/v1/statuses/01ABC/bookmark',undefined,async()=>{
      throw Error('synthetic SQL offline');
    });
    expect(result).toEqual({status:401,data:null});
    expect(requests).toBe(0);
  });

  test('REST waits on the final SQL witness; withdrawal during its in-flight query denies dispatch',async()=>{
    let entered!:()=>void,complete!:(value:boolean)=>void,requests=0;
    const started=new Promise<void>(resolve=>{entered=resolve;});
    const sql=new Promise<boolean>(resolve=>{complete=resolve;});
    globalThis.fetch=(async()=>{requests++;return new Response('{}');}) as typeof fetch;
    const pending=fedizenSend('rest-dispatch-race','POST','/api/v1/statuses/01ABC/bookmark',undefined,async()=>{
      entered();return sql;
    });
    await started;
    expect(requests).toBe(0);
    complete(false);
    expect(await pending).toEqual({status:401,data:null});
    expect(requests).toBe(0);
  });

  test('media upload uses the same post-budget witness, without accepting a file under old consent',async()=>{
    let sent=0;
    globalThis.fetch=(async()=>{sent++;return new Response('{}');}) as typeof fetch;
    const file=new Blob([new Uint8Array([0x89,0x50,0x4e,0x47])],{type:'image/png'});
    const response=await fedizenUpload('upload-dispatch-denied',file,'tiny.png','alt',4096,async()=>false);
    expect(response).toEqual({status:401});
    expect(sent).toBe(0);
  });

  test('GraphQL mutation rejects stale owner after admission, without one fetch or retry',async()=>{
    let sent=0,checks=0;
    await expect(requestBonfireGraphQL({
      operation:'mutation',document:'mutation AtlasTest { ok }',
      accessToken:'graphql-dispatch-denied',
      authorizeMutation:async()=>{checks++;return false;},
      validate:(v:unknown)=>v,
      fetchImpl:(async()=>{sent++;return new Response('{"data":{"ok":true}}');}) as typeof fetch,
    })).rejects.toMatchObject({kind:'http',status:401});
    expect(checks).toBe(1);
    expect(sent).toBe(0);
  });

  test('GraphQL SQL exception fails closed, no remote mutation',async()=>{
    let sent=0;
    await expect(requestBonfireGraphQL({
      operation:'mutation',document:'mutation AtlasTest { ok }',
      accessToken:'graphql-dispatch-exception',
      authorizeMutation:async()=>{throw Error('canonical SQL unavailable');},
      validate:(v:unknown)=>v,
      fetchImpl:(async()=>{sent++;return new Response('{"data":{"ok":true}}');}) as typeof fetch,
    })).rejects.toMatchObject({kind:'http',status:401});
    expect(sent).toBe(0);
  });

  test('permitted GraphQL write is still one attempt after an ambiguous 503 response',async()=>{
    let sent=0,checks=0;
    await expect(requestBonfireGraphQL({
      operation:'mutation',document:'mutation AtlasTest { ok }',
      accessToken:'graphql-dispatch-one-attempt',
      authorizeMutation:async()=>{checks++;return true;},
      validate:(v:unknown)=>v,
      fetchImpl:(async()=>{sent++;return new Response('',{status:503});}) as typeof fetch,
    })).rejects.toMatchObject({kind:'http',status:503});
    expect(checks).toBe(1);
    expect(sent).toBe(1);
  });

  test('REST never dispatches when another in-flight request publishes Retry-After during owner SQL',async()=>{
    const token='rest-retry-after-during-sql';
    const key=await accountKey(token);
    let sent=0;
    globalThis.fetch=(async()=>{sent++;return new Response('{}');}) as typeof fetch;
    const result=await fedizenSend(token,'POST','/api/v1/statuses/01ABC/bookmark',undefined,async()=>{
      noteRateLimited(key,'30');return true;
    });
    expect(result).toEqual({status:429,data:null});
    expect(sent).toBe(0);
  });

  test('GraphQL never dispatches a mutation when Retry-After lands during owner SQL',async()=>{
    const token='graphql-retry-after-during-sql';
    const key=await accountKey(token);
    let sent=0;
    await expect(requestBonfireGraphQL({
      operation:'mutation',document:'mutation AtlasTest { ok }',accessToken:token,
      authorizeMutation:async()=>{noteRateLimited(key,'30');return true;},
      validate:(v:unknown)=>v,
      fetchImpl:(async()=>{sent++;return new Response('{"data":{"ok":true}}');}) as typeof fetch,
    })).rejects.toMatchObject({kind:'http',status:429});
    expect(sent).toBe(0);
  });

  test('a read never accepts a mutation-only authorization guard',async()=>{
    let sent=0;
    await expect(requestBonfireGraphQL({
      operation:'query',document:'query AtlasTest { ok }',
      authorizeMutation:async()=>true,
      validate:(v:unknown)=>v,
      fetchImpl:(async()=>{sent++;return new Response('{"data":{"ok":true}}');}) as typeof fetch,
    })).rejects.toMatchObject({kind:'invalid-response'});
    expect(sent).toBe(0);
  });
});
