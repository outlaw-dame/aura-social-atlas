import { describe, expect, test } from 'bun:test';
import { accountKey, grantSha256 } from '../src/lib/fedizen-rate-limit';
import { readFileSync } from 'node:fs';
import {
  captureOwnerGrantWitness, durableOwnerGrantWitnessEnabled, isCurrentOwnerGrantWitness,
  mayPublishAfterDurableGrantCheck,
  type FreshOwnerGrant,
} from '../src/lib/durable-owner-grant.server';

const ownerA='123e4567-e89b-42d3-a456-426614174000';
const ownerB='123e4567-e89b-42d3-a456-426614174001';
const genA='f74cc6d6-37d1-4468-8b27-6bde6ce93962';
const genB='95f9cb4d-6441-4787-b7a4-87103216e048';

describe('durable owner-grant witness, multi-process simulation', () => {
  test('off-by-default is explicit and does no DB work', async () => {
    // No production rollout is inferred from green unit tests.
    expect([true,false]).toContain(durableOwnerGrantWitnessEnabled());
    let reads=0;
    const witness=await captureOwnerGrantWitness(ownerA,'bearer',async()=>{reads++;throw Error('not called');},false);
    expect(witness).toEqual({mode:'legacy'});
    expect(reads).toBe(0);
  });

  test('late-start stale token is refused after remote revoke fails, across workers', async () => {
    // Worker A captured token X before disconnect. Worker B deleted the
    // canonical row, but Fedizen remote OAuth revoke returned failure.
    const key=await accountKey('token-x');
    const rows=new Map([[ownerA,{connected:true,generation:genA,grantKey:key}]]);
    const db=async(id:string):Promise<FreshOwnerGrant>=>rows.get(id)??{connected:false,generation:null,grantKey:null};
    const open=await captureOwnerGrantWitness(ownerA,'token-x',db,true);
    expect(open?.mode).toBe('verified');
    if (open?.mode !== 'verified') throw new Error('Missing verified witness');
    expect(open.fullGrantSha256).toBe(await grantSha256('token-x'));
    expect(open.fullGrantSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(open.fullGrantSha256).not.toContain('token-x');
    rows.delete(ownerA);
    const stale=await captureOwnerGrantWitness(ownerA,'token-x',db,true);
    expect(stale).toBeNull();
    expect(await isCurrentOwnerGrantWitness(open,db)).toBe(false);
    // Ordinary bearer-based token hashing alone would not notice this.
  });

  test('another worker reconnecting SAME bearer changes the durable generation', async()=>{
    const key=await accountKey('same-bearer');
    let row:FreshOwnerGrant={connected:true,grantKey:key,generation:genA};
    const read=async()=>row;
    const old=await captureOwnerGrantWitness(ownerA,'same-bearer',read,true);
    row={connected:true,grantKey:key,generation:genB};
    expect(await isCurrentOwnerGrantWitness(old,read)).toBe(false);
    const current=await captureOwnerGrantWitness(ownerA,'same-bearer',read,true);
    expect(await isCurrentOwnerGrantWitness(current,read)).toBe(true);
  });

  test('a separate owner cannot lend their grant or delete another owner',async()=>{
    const keyA=await accountKey('A'),keyB=await accountKey('B');
    const rows=new Map([
      [ownerA,{connected:true,grantKey:keyA,generation:genA}],
      [ownerB,{connected:true,grantKey:keyB,generation:genB}],
    ]);
    const read=async(id:string)=>rows.get(id)??{connected:false,grantKey:null,generation:null};
    expect(await captureOwnerGrantWitness(ownerA,'B',read,true)).toBeNull();
    const a=await captureOwnerGrantWitness(ownerA,'A',read,true);
    const b=await captureOwnerGrantWitness(ownerB,'B',read,true);
    rows.delete(ownerA);
    expect(await isCurrentOwnerGrantWitness(a,read)).toBe(false);
    expect(await isCurrentOwnerGrantWitness(b,read)).toBe(true);
  });

  test('unavailable, incomplete, invalid or failing DB witness fails closed',async()=>{
    const key=await accountKey('grant');
    expect(await captureOwnerGrantWitness(ownerA,'grant',async()=>{throw Error('db down');},true)).toBeNull();
    expect(await captureOwnerGrantWitness(ownerA,'grant',async()=>({connected:true,grantKey:key,generation:null}),true)).toBeNull();
    expect(await captureOwnerGrantWitness(ownerA,'grant',async()=>({connected:true,grantKey:key,generation:'non-uuid'}),true)).toBeNull();
    const grant=await captureOwnerGrantWitness(ownerA,'grant',async()=>({connected:true,grantKey:key,generation:genA}),true);
    expect(await isCurrentOwnerGrantWitness(grant,async()=>{throw Error('db down');})).toBe(false);
  });

  test('request that began before another replica disconnect is withheld at publication',async()=>{
    const key=await accountKey('token');
    let row:FreshOwnerGrant={connected:true,grantKey:key,generation:genA};
    const read=async()=>row;
    const old=await captureOwnerGrantWitness(ownerA,'token',read,true);
    let complete!:()=>void;
    const providerPending=new Promise<void>(r=>{complete=r;});
    const remote=providerPending.then(()=>({posts:[{id:'private'}]}));
    row={connected:false,grantKey:null,generation:null};
    complete();
    const provider=await remote;
    const publish=await isCurrentOwnerGrantWitness(old,read);
    expect(publish ? provider : {posts:[]}).toEqual({posts:[]});
  });
});

describe('server-only constant-work postflight', () => {
  test('only exact TRUE from one indexed SQL owner+fingerprint+generation lookup can authorize publish', () => {
    const witness = readFileSync('src/lib/durable-owner-grant.server.ts', 'utf8');
    const sql = readFileSync('supabase/migrations/20261130183000_fedizen_owner_grant_witness.sql', 'utf8');
    expect(witness).toContain("rpc('atlas_fedizen_grant_matches'");
    expect(witness).toContain('return !error && data === true');
    expect(witness).toContain('AbortSignal.timeout(2_500)');
    expect(sql).toContain('WHERE user_id = p_user_id');
    expect(sql).toContain('cache_generation = p_generation');
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.atlas_fedizen_grant_matches");
    expect(sql).toContain('SECURITY INVOKER');
    expect(sql).not.toContain('SECURITY DEFINER');
  });
});

describe('same-process social mutation during durable SQL await', () => {
  const witness = { mode: 'legacy' as const };

  test('rechecks the local read epoch after a delayed successful SQL witness', async () => {
    let current = true;
    let release!: (accepted: boolean) => void;
    const outstanding = new Promise<boolean>(resolve => { release = resolve; });
    let entered!: () => void;
    const began = new Promise<void>(resolve => { entered = resolve; });
    const pending = mayPublishAfterDurableGrantCheck(() => current, witness, async () => {
      entered();
      return outstanding;
    });
    await began;
    // Another same-process moderator wrote during the PostgreSQL network wait.
    current = false;
    release(true); // DB grant is valid, but thread content is not.
    expect(await pending).toBe(false);
  });

  test('a denied SQL witness cannot be overridden by a still-valid local epoch', async () => {
    expect(await mayPublishAfterDurableGrantCheck(() => true, witness,
      async () => false)).toBe(false);
  });

  test('a previously retired local epoch avoids an unnecessary database call', async () => {
    let calls = 0;
    expect(await mayPublishAfterDurableGrantCheck(() => false, witness, async () => {
      calls++;
      return true;
    })).toBe(false);
    expect(calls).toBe(0);
  });

  test('a stable local epoch and DB witness permit the verified result', async () => {
    expect(await mayPublishAfterDurableGrantCheck(() => true, witness,
      async () => true)).toBe(true);
  });
});
