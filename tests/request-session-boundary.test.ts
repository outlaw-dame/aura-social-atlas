import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { capturedRequestSession, withRequestSession } from '../src/integrations/supabase/request-session.server';
import { beginOwnerReadBatch } from '../src/lib/fedizen-owner-batch-witness.server';
import { ownerPersonalRead } from '../src/lib/owner-personal-read.server';
import { fedizenGet, fedizenSend } from '../src/lib/fedizen.server';
import { resetRateLimitState } from '../src/lib/fedizen-rate-limit';
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222';
const grant={access_token:'request-session-fixture',cache_generation:'33333333-3333-4333-8333-333333333333'};
const originalFetch=globalThis.fetch;
beforeEach(resetRateLimitState);
afterEach(()=>{globalThis.fetch=originalFetch;resetRateLimitState();});
const gate=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};};

describe('original Atlas session continuation for admitted private requests',()=>{
  test('withdrawal while an authenticated handler awaits withholds the whole result',async()=>{
    let active=true;
    const entered=gate(),resume=gate();
    const result=withRequestSession(A,async()=>active,async()=>{
      entered.resolve();await resume.promise;return {private:'never publish'};
    });
    // Attach an ordinary rejection handler before releasing the gate. Bun's
    // promise matcher can wait synchronously; never invoke it before GO.
    const observed=result.then(()=>null,e=>e as Error);
    await entered.promise;active=false;resume.resolve();
    expect((await observed)?.message).toBe('Unauthorized: Session has ended');
  });
  test('session withdrawal after grant preflight prevents actual REST dispatch even with valid Fedizen grant',async()=>{
    let active=true,egress=0;
    globalThis.fetch=(async()=>{egress++;return new Response('[]');}) as typeof fetch;
    const result=withRequestSession(A,async()=>active,async()=>{
      return ownerPersonalRead(A,grant,async()=>{
        active=false;
        const r=await fedizenGet(grant.access_token,'/api/v1/timelines/home?limit=20');
        expect(r.status).toBe(401);
        return r;
      },(o,g)=>beginOwnerReadBatch(o,g,async()=>true,true));
    });
    await expect(result).rejects.toThrow('Unauthorized: Session has ended');
    expect(egress).toBe(0);
  });
  test('write permit loses authority independently of the Fedizen OAuth grant',async()=>{
    let active=true,egress=0;
    globalThis.fetch=(async()=>{egress++;return new Response('{}');}) as typeof fetch;
    const result=withRequestSession(A,async()=>active,async()=>{
      const batch=await beginOwnerReadBatch(A,grant,async()=>true,true);
      expect(batch).not.toBeNull();
      active=false;
      const r=await fedizenSend(grant.access_token,'POST','/api/v1/statuses/01TEST/favourite',undefined,batch!.mayWrite);
      expect(r.status).toBe(401);
      return r;
    });
    await expect(result).rejects.toThrow('Unauthorized: Session has ended');
    expect(egress).toBe(0);
  });
  test('failed session checks are terminal to the request and isolated between owners',async()=>{
    let valid=true;
    const a=withRequestSession(A,async()=>valid,async()=>{
      const verify=capturedRequestSession(A)!;
      expect(await capturedRequestSession(B)!()).toBe(false);
      valid=false;expect(await verify()).toBe(false);
      valid=true;expect(await verify()).toBe(false);
      return 'a';
    });
    const b=withRequestSession(B,async()=>true,async()=>await capturedRequestSession(B)!());
    await expect(a).rejects.toThrow('Unauthorized: Session has ended');
    expect(await b).toBe(true);
  });
  test('closed scope and aborted requests cannot retain authority',async()=>{
    let check!:()=>Promise<boolean>;
    expect(await withRequestSession(A,async()=>true,async()=>{check=capturedRequestSession(A)!;return true;})).toBe(true);
    expect(await check()).toBe(false);
    const controller=new AbortController();
    await expect(withRequestSession(A,async()=>true,async()=>{controller.abort();return true;},controller.signal)).rejects.toThrow('Unauthorized: Session has ended');
  });
});
