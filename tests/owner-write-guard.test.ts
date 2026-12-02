import { beforeEach, afterEach, describe, expect, test } from 'bun:test';
import { beginOwnerReadBatch, type OwnerGrantCheck } from '../src/lib/fedizen-owner-batch-witness.server';
import { ownerWriteGuard } from '../src/lib/owner-write-guard.server';
import {
  accountKey, forgetAccountReads, grantSha256, resetRateLimitState, retireAccountGrant,
} from '../src/lib/fedizen-rate-limit';

const A='11111111-1111-4111-8111-111111111111';
const B='22222222-2222-4222-8222-222222222222';
const G1='33333333-3333-4333-8333-333333333333';
const G2='44444444-4444-4444-8444-444444444444';
const token='synthetic-write-owner-token';
const grant=(generation=G1)=>({access_token:token,cache_generation:generation});

beforeEach(resetRateLimitState);
afterEach(resetRateLimitState);

describe('owner-bound one-attempt write continuation',()=>{
  test('one preflight, then exact SQL check immediately pre/post non-repeatable egress',async()=>{
    const hash=await grantSha256(token);
    let checks=0,writes=0;
    const check:OwnerGrantCheck=async(o,h,g)=>{checks++;return o===A&&h===hash&&g===G1;};
    const batch=await beginOwnerReadBatch(A,grant(),check,true);
    const mayWrite=ownerWriteGuard(batch);
    expect(await mayWrite()).toBe(true);
    writes++;
    expect(await mayWrite()).toBe(true);
    expect(writes).toBe(1);
    expect(checks).toBe(3);
  });

  test('old grant captured before remote revocation cannot dispatch after slow lookup',async()=>{
    const hash=await grantSha256(token);
    const canonical=new Map([[A,{hash,generation:G1}]]);
    const check:OwnerGrantCheck=async(o,h,g)=>canonical.get(o)?.hash===h&&canonical.get(o)?.generation===g;
    const guard=ownerWriteGuard(await beginOwnerReadBatch(A,grant(),check,true));
    const slowLookup=Promise.resolve('found');
    await slowLookup;
    canonical.delete(A);
    let sent=0;
    if(await guard())sent++;
    expect(sent).toBe(0);
    expect(await guard()).toBe(false);
  });

  test('same token and new consent UUID cannot resurrect old write, independent B survives',async()=>{
    const hash=await grantSha256(token);
    const canonical=new Map([[A,{hash,generation:G1}],[B,{hash,generation:G1}]]);
    const check:OwnerGrantCheck=async(o,h,g)=>canonical.get(o)?.hash===h&&canonical.get(o)?.generation===g;
    const old=ownerWriteGuard(await beginOwnerReadBatch(A,grant(),check,true));
    const other=ownerWriteGuard(await beginOwnerReadBatch(B,grant(),check,true));
    canonical.set(A,{hash,generation:G2});
    expect(await old()).toBe(false);
    expect(await other()).toBe(true);
    const renewed=ownerWriteGuard(await beginOwnerReadBatch(A,grant(G2),check,true));
    expect(await renewed()).toBe(true);
  });

  test('remote mutation result is not acknowledged after owner revoke, never sent twice',async()=>{
    const hash=await grantSha256(token);
    let live=true,dispatch=0;
    const check:OwnerGrantCheck=async(o,h,g)=>live&&o===A&&h===hash&&g===G1;
    const guard=ownerWriteGuard(await beginOwnerReadBatch(A,grant(),check,true));
    expect(await guard()).toBe(true);
    dispatch++;
    live=false;
    const acknowledged=await guard();
    expect(acknowledged).toBe(false);
    expect(dispatch).toBe(1);
  });

  test('legitimate write invalidates read epoch but not the captured canonical grant',async()=>{
    const batch=await beginOwnerReadBatch(A,grant(),async()=>true,true);
    const guard=ownerWriteGuard(batch);
    forgetAccountReads(await accountKey(token));
    expect(await batch!.mayPublish()).toBe(false);
    expect(await guard()).toBe(true);
  });

  test('local grant retirement, missing batch, malformed witness, SQL exception fail closed',async()=>{
    expect(await ownerWriteGuard(null)()).toBe(false);
    expect(await ownerWriteGuard({mayWrite:async()=>undefined as unknown as boolean})()).toBe(false);
    expect(await ownerWriteGuard({mayWrite:async()=>{throw Error('supabase unavailable');}})()).toBe(false);
    const batch=await beginOwnerReadBatch(A,grant(),async()=>true,true);
    retireAccountGrant(await accountKey(token));
    expect(await ownerWriteGuard(batch)()).toBe(false);
    expect(await beginOwnerReadBatch(A,grant(),async()=>true,true)).toBeNull();
  });
});
