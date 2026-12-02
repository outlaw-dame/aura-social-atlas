import { beforeEach, afterEach, describe, expect, test } from 'bun:test';
import { ownerPersonalRead } from '../src/lib/owner-personal-read.server';
import { beginOwnerReadBatch, type OwnerGrantCheck } from '../src/lib/fedizen-owner-batch-witness.server';
import {
  grantSha256, forgetAccountReads, accountKey,
  retireAccountGrant, resetRateLimitState,
} from '../src/lib/fedizen-rate-limit';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const G1 = '33333333-3333-4333-8333-333333333333';
const G2 = '44444444-4444-4444-8444-444444444444';
const bearer = 'synthetic-never-publish-opaque';
const grant = (generation = G1) => ({access_token:bearer,cache_generation:generation});

beforeEach(resetRateLimitState);
afterEach(resetRateLimitState);

describe('personally authorized private provider batch boundary', () => {
  test('one preflight and one postflight for a batch of 20 statuses, not per item', async () => {
    let sql = 0, reads = 0;
    const begin = (owner:string, conn:ReturnType<typeof grant>) =>
      beginOwnerReadBatch(owner,conn,async() => {sql++;return true;},true);
    const v=await ownerPersonalRead(A,grant(),async() => {
      reads++;
      return Array.from({length:20},(_,i)=>({id:i,secret:'private'}));
    },begin);
    expect(v.ok).toBe(true);
    if(v.ok) expect(v.value).toHaveLength(20);
    expect(sql).toBe(2);
    expect(reads).toBe(1);
  });

  test('late-start bearer captured before revoke cannot dispatch even once', async() => {
    const current=new Map([[A,{hash:await grantSha256(bearer),generation:G1}]]);
    let egress=0;
    const check:OwnerGrantCheck=async(id,hash,gen)=>current.get(id)?.hash===hash && current.get(id)?.generation===gen;
    const begin=(owner:string,g:ReturnType<typeof grant>)=>beginOwnerReadBatch(owner,g,check,true);
    current.delete(A);
    const out=await ownerPersonalRead(A,grant(),async()=>{egress++;return {secret:'denied'};},begin);
    expect(out).toEqual({ok:false});
    expect(egress).toBe(0);
  });

  test('revocation while provider batch is in flight discards entire private response',async()=>{
    const current=new Map([[A,{hash:await grantSha256(bearer),generation:G1}]]);
    const check:OwnerGrantCheck=async(id,hash,gen)=>current.get(id)?.hash===hash&&current.get(id)?.generation===gen;
    let resolve!:()=>void,entered!:()=>void;
    const arriving=new Promise<void>(r=>{entered=r;});
    const held=new Promise<void>(r=>{resolve=r;});
    const pending=ownerPersonalRead(A,grant(),async()=>{
      entered();await held;return [{secret:'never-return-to-buyer'}];
    },(o,g)=>beginOwnerReadBatch(o,g,check,true));
    await arriving;
    current.delete(A);resolve();
    expect(await pending).toEqual({ok:false});
  });

  test('same bearer reconsent does not validate stale-generation response, owner B survives',async()=>{
    const hash=await grantSha256(bearer);
    const live=new Map([[A,{hash,generation:G1}],[B,{hash,generation:G1}]]);
    const check:OwnerGrantCheck=async(id,h,g)=>live.get(id)?.hash===h && live.get(id)?.generation===g;
    const begin=(o:string,g:ReturnType<typeof grant>)=>beginOwnerReadBatch(o,g,check,true);
    const first=await ownerPersonalRead(A,grant(),async()=>{live.set(A,{hash,generation:G2});return 'private-old';},begin);
    expect(first).toEqual({ok:false});
    const second=await ownerPersonalRead(A,grant(G2),async()=> 'private-new',begin);
    const other=await ownerPersonalRead(B,grant(),async()=> 'untouched',begin);
    expect(second).toEqual({ok:true,value:'private-new'});
    expect(other).toEqual({ok:true,value:'untouched'});
  });

  test('canonical DB failure, local read epoch rotation and local grant retirement fail closed',async()=>{
    const gate=(o:string,g:ReturnType<typeof grant>)=>beginOwnerReadBatch(o,g,async()=>true,true);
    const key=await accountKey(bearer);
    const blocked=await ownerPersonalRead(A,grant(),async()=>{
      forgetAccountReads(key);return 'private';
    },gate);
    expect(blocked).toEqual({ok:false});
    const denied=await ownerPersonalRead(A,grant(),async()=>{
      retireAccountGrant(key);return 'private';
    },gate);
    expect(denied).toEqual({ok:false});
    let egress=0;
    const fail=(o:string,g:ReturnType<typeof grant>)=>
      beginOwnerReadBatch(o,g,async()=>{throw Error('database down');},true);
    const out=await ownerPersonalRead(A,grant(),async()=>{egress++;return 'private';},fail);
    expect(out).toEqual({ok:false});
    expect(egress).toBe(0);
  });

  test('failed enrichment cannot return partially collected posts or account secrets',async()=>{
    const gate=(o:string,g:ReturnType<typeof grant>)=>beginOwnerReadBatch(o,g,async()=>true,true);
    const out=await ownerPersonalRead(A,grant(),async()=>{
      const partial=['private-post-1'];partial.push('private-post-2');
      throw Error('upstream timed out');
    },gate);
    expect(out).toEqual({ok:false});
    expect(JSON.stringify(out)).not.toContain(bearer);
    expect(JSON.stringify(out)).not.toContain('private-post');
  });
});
