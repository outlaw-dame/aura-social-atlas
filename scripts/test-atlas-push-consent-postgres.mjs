/** Exact migration acceptance against disposable PostgreSQL, never a live account. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { safeDisposablePostgresUrl } from './disposable-postgres-url.mjs';

const url = process.env.ATLAS_MIGRATION_TEST_DATABASE_URL;
if (!safeDisposablePostgresUrl(url)) throw Error('DISPOSABLE_POSTGRES_REQUIRED');
const a = postgres(url,{max:1,prepare:false,connect_timeout:3});
const b = postgres(url,{max:1,prepare:false,connect_timeout:3});
const ownerA = randomUUID(), ownerB = randomUUID();
const hash = token => createHash('sha256').update(token).digest('hex');
const token = 'synthetic-push-owner-a', digest = hash(token), other = hash('synthetic-push-owner-b');
const candidate = id => ({relay_id:id,sealed_private:'sealed',iv:'iv',public_key:'pub',auth_secret:'auth'});
const dev = suffix => ({endpoint:'https://fcm.googleapis.com/fcm/send/'+suffix,p256dh:'key',auth:'auth'});
const relay1 = 'a'.repeat(32), relay2 = 'b'.repeat(32), relay3 = 'c'.repeat(32);
const reserve = async(s,u,g,h,r,d,n) => (await s.unsafe(
  'SELECT public.atlas_push_reserve($1::uuid,$2::uuid,$3::text,$4::jsonb,$5::jsonb,$6::uuid) AS result',
  [u,g,h,s.json(candidate(r)),s.json(d),n]))[0].result;
const finish = async(s,u,g,h,r,d,n) => (await s.unsafe(
  "SELECT public.atlas_push_finish($1::uuid,$2::uuid,$3::text,$4::text,'server','{}'::jsonb,'all',$5::jsonb,$6::uuid) AS result",
  [u,g,h,r,s.json(d),n]))[0].result;
const remove = async(s,u,d) => (await s.unsafe('SELECT public.atlas_push_remove($1::uuid,$2::text) AS result',[u,d]))[0].result;
const devices = (s,u,g,h,r) => s.unsafe('SELECT * FROM public.atlas_push_current_devices($1::uuid,$2::text,$3::uuid,$4::text)',[u,r,g,h]);
const generation = async(s,u) => (await s.unsafe('SELECT cache_generation FROM public.fedizen_connections WHERE user_id=$1::uuid',[u]))[0].cache_generation;

try {
  const ddl = file => readFileSync(new URL('../supabase/migrations/'+file,import.meta.url),'utf8');
  await a.unsafe(ddl('20261117020000_push_relay.sql'));
  const legacy = randomUUID();
  await a.unsafe('INSERT INTO auth.users(id) VALUES ($1::uuid)',[legacy]);
  await a.unsafe("INSERT INTO public.atlas_push_relays(user_id,relay_id,sealed_private,iv,public_key,auth_secret) VALUES ($1::uuid,$2,'sealed','iv','pub','auth')",[legacy,'l'.repeat(32)]);
  const migration = ddl('20261202033000_atlas_push_relay_consent.sql');
  try {
    await assert.rejects(a.unsafe(migration), /ATLAS_PUSH_LEGACY_STATE_REQUIRES_REVIEW/);
  } finally {
    await a.unsafe('ROLLBACK');
  }
  assert.equal((await b.unsafe('SELECT relay_id FROM public.atlas_push_relays WHERE user_id=$1::uuid',[legacy])).length,1);
  await a.unsafe('DELETE FROM auth.users WHERE id=$1::uuid',[legacy]);
  await a.unsafe(migration);
  for (const signature of [
    'atlas_push_reserve(uuid,uuid,text,jsonb,jsonb,uuid)',
    'atlas_push_finish(uuid,uuid,text,text,text,jsonb,text,jsonb,uuid)',
    'atlas_push_remove(uuid,text,text,uuid)',
    'atlas_push_current_relay(uuid,text,uuid,text,uuid)',
    'atlas_push_current_devices(uuid,text,uuid,text)',
    'atlas_push_retire_grant()',
  ]) {
    const sig='public.'+signature;
    const [acl]=await a.unsafe("SELECT has_function_privilege('service_role',$1,'EXECUTE') AS service, has_function_privilege('anon',$1,'EXECUTE') AS anon, has_function_privilege('authenticated',$1,'EXECUTE') AS member, (SELECT prosecdef FROM pg_proc WHERE oid=$1::regprocedure) AS def",[sig]);
    assert.deepEqual({...acl},{service:true,anon:false,member:false,def:false},sig);
  }
  await a.unsafe('INSERT INTO auth.users(id) VALUES ($1::uuid),($2::uuid)',[ownerA,ownerB]);
  await a.unsafe("INSERT INTO public.fedizen_connections(user_id,access_token,scope) VALUES ($1::uuid,$2,'write'),($3::uuid,$4,'write')",[ownerA,token,ownerB,'synthetic-push-owner-b']);
  const ga=await generation(a,ownerA), gb=await generation(a,ownerB);
  const d1=dev('one'),d2=dev('two'),d3=dev('three');
  const n1=randomUUID(),n2=randomUUID(),n3=randomUUID();
  assert.equal((await reserve(a,ownerA,ga,digest,relay1,d1,n1)).relay_id,relay1);
  assert.equal((await devices(b,ownerA,ga,digest,relay1)).length,0,'pending device never receives push');
  assert.equal(await finish(b,ownerA,ga,digest,relay1,d1,n1),true);
  assert.equal((await reserve(b,ownerA,ga,digest,relay2,d2,n2)).relay_id,relay1,'canonical relay shared');
  assert.equal(await reserve(b,ownerB,gb,other,relay3,d1,randomUUID()),null,'no endpoint ownership transfer');
  assert.equal(await remove(a,ownerA,d2.endpoint),true);
  assert.equal(await finish(b,ownerA,ga,digest,relay1,d2,n2),false,'withdrawn pending device cannot resurrect');
  assert.equal((await devices(b,ownerA,ga,digest,relay1)).length,1);
  const renewed=randomUUID();
  assert.equal((await reserve(a,ownerA,ga,digest,relay1,d1,renewed)).relay_id,relay1);
  assert.equal(await finish(a,ownerA,ga,digest,relay1,d1,renewed),true);
  await b.unsafe('SELECT public.atlas_push_remove($1::uuid,$2::text,$3::text,$4::uuid)',[ownerA,d1.endpoint,relay1,n1]);
  assert.equal((await devices(b,ownerA,ga,digest,relay1)).length,1,'old Gone response cannot delete renewed device');
  assert.equal((await b.unsafe('SELECT public.atlas_push_current_relay($1::uuid,$2::text,$3::uuid,$4::text,$5::uuid) AS current',[ownerA,relay1,ga,digest,n2]))[0].current,false,'removed nonce loses dispatch permit');
  // Both operations are committed from independent sessions; either order is safe.
  await Promise.all([remove(a,ownerA,null),reserve(b,ownerA,ga,digest,relay2,d3,n3)]);
  const live=await b.unsafe('SELECT relay_id FROM public.atlas_push_relays WHERE user_id=$1::uuid',[ownerA]);
  if(live.length) {
    assert.equal(live[0].relay_id,relay2);
    assert.equal(await finish(b,ownerA,ga,digest,relay2,d3,n3),true);
  } else {
    assert.equal(await finish(b,ownerA,ga,digest,relay1,d3,n3),false);
    assert.equal(await finish(b,ownerA,ga,digest,relay2,d3,n3),false);
  }
  // A new generation with the same bearer retires the entire relay and every device.
  await a.unsafe('UPDATE public.fedizen_connections SET cache_generation=$2::uuid WHERE user_id=$1::uuid',[ownerA,randomUUID()]);
  const next=await generation(a,ownerA);
  assert.notEqual(next,ga);
  assert.equal((await devices(b,ownerA,ga,digest,relay1)).length,0);
  assert.equal(await reserve(b,ownerA,ga,digest,relay1,d1,randomUUID()),null);
  const freshNonce=randomUUID();
  assert.equal((await reserve(b,ownerA,next,digest,relay1,d1,freshNonce)).relay_id,relay1);
  assert.equal(await finish(b,ownerA,next,digest,relay1,d1,freshNonce),true);
  await a.unsafe('DELETE FROM public.fedizen_connections WHERE user_id=$1::uuid',[ownerA]);
  assert.equal((await devices(b,ownerA,next,digest,relay1)).length,0);
  assert.equal((await b.unsafe('SELECT id FROM public.atlas_push_devices WHERE user_id=$1::uuid',[ownerA])).length,0);
  assert.equal(await finish(b,ownerA,next,digest,relay1,d1,freshNonce),false);
  const bNonce=randomUUID();
  assert.equal((await reserve(b,ownerB,gb,other,relay3,d1,bNonce)).relay_id,relay3);
  assert.equal(await finish(b,ownerB,gb,other,relay3,d1,bNonce),true);
  // Restricted auth deletion must use FK cascade, not acquire push table ACLs.
  await a.unsafe('CREATE ROLE atlas_push_test_auth_admin NOLOGIN');
  await a.unsafe('GRANT USAGE ON SCHEMA auth TO atlas_push_test_auth_admin');
  await a.unsafe('GRANT SELECT, DELETE ON auth.users TO atlas_push_test_auth_admin');
  try {
    await a.begin(async tx => {
      await tx.unsafe('SET LOCAL ROLE atlas_push_test_auth_admin');
      await tx.unsafe('DELETE FROM auth.users WHERE id=$1::uuid',[ownerB]);
    });
    assert.equal((await devices(b,ownerB,gb,other,relay3)).length,0);
    assert.equal((await b.unsafe('SELECT relay_id FROM public.atlas_push_relays WHERE user_id=$1::uuid',[ownerB])).length,0);
  } finally {
    await a.unsafe('DROP OWNED BY atlas_push_test_auth_admin');
    await a.unsafe('DROP ROLE atlas_push_test_auth_admin');
  }
  console.log('PASS: relay generation, two SQL sessions, endpoint isolation, pending withdrawal, concurrent enrollment and same-bearer reconnect');
} finally {
  await Promise.allSettled([a.end({timeout:3}),b.end({timeout:3})]);
}
