/** Owner-grant SQL authority: disposable PostgreSQL with two independent sessions. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { safeDisposablePostgresUrl } from './disposable-postgres-url.mjs';

const url = process.env.ATLAS_MIGRATION_TEST_DATABASE_URL;
if (!safeDisposablePostgresUrl(url)) throw Error('DISPOSABLE_POSTGRES_REQUIRED');
const a = postgres(url, { max: 1, prepare: false, connect_timeout: 3 });
const b = postgres(url, { max: 1, prepare: false, connect_timeout: 3 });
const ownerA = '00000000-0000-4000-8000-000000000005';
const ownerB = '00000000-0000-4000-8000-000000000006';
const tokenA = 'synthetic-owner-a-opaque-bearer';
const tokenB = 'synthetic-owner-b-opaque-bearer';
const hash = token => createHash('sha256').update(token, 'utf8').digest('hex');
const witness = (session, owner, digest, generation) => session.unsafe(
  'SELECT public.atlas_fedizen_grant_matches($1::uuid,$2::text,$3::uuid) AS current',
  [owner,digest,generation],
);
try {
  const ddl = readFileSync(new URL('../supabase/migrations/20261201120000_fedizen_owner_batch_grant_witness.sql', import.meta.url),'utf8');
  await a.unsafe(ddl);
  await b.unsafe(ddl); // repeated migrations must preserve existing authority
  const sig = 'public.atlas_fedizen_grant_matches(uuid,text,uuid)';
  const [acl] = await b.unsafe(
    "SELECT has_function_privilege('service_role',$1,'EXECUTE') AS service, has_function_privilege('anon',$1,'EXECUTE') AS anon, has_function_privilege('authenticated',$1,'EXECUTE') AS member",
    [sig],
  );
  assert.equal(acl.service,true);
  assert.equal(acl.anon,false);
  assert.equal(acl.member,false);
  const [def] = await b.unsafe('SELECT prosecdef FROM pg_proc WHERE oid=$1::regprocedure', [sig]);
  assert.equal(def.prosecdef,false);

  await a.unsafe('INSERT INTO auth.users(id) VALUES ($1::uuid),($2::uuid) ON CONFLICT DO NOTHING',[ownerA,ownerB]);
  await a.unsafe('DELETE FROM public.fedizen_connections WHERE user_id IN ($1::uuid,$2::uuid)',[ownerA,ownerB]);
  await a.unsafe(
    "INSERT INTO public.fedizen_connections(user_id,access_token,scope) VALUES ($1::uuid,$2::text,'read'),($3::uuid,$4::text,'read')",
    [ownerA,tokenA,ownerB,tokenB],
  );
  const gen = await a.unsafe('SELECT user_id,cache_generation FROM public.fedizen_connections WHERE user_id IN ($1::uuid,$2::uuid)',[ownerA,ownerB]);
  const ga = gen.find(x=>x.user_id===ownerA)?.cache_generation;
  const gb = gen.find(x=>x.user_id===ownerB)?.cache_generation;
  assert.ok(ga && gb);
  assert.equal((await b.unsafe('SELECT public.atlas_fedizen_grant_matches($1::uuid,$2::text,$3::uuid) AS current',[ownerA,hash(tokenA),ga]))[0].current,true);
  assert.equal((await witness(a,ownerB,hash(tokenB),gb))[0].current,true);
  assert.equal((await witness(a,ownerB,hash(tokenA),ga))[0].current,false);
  assert.equal((await witness(b,ownerA,hash(tokenB),gb))[0].current,false);
  assert.equal((await witness(b,ownerA,hash('incorrect'),ga))[0].current,false);

  // Canonical withdrawal on session A is visible immediately to B, even if
  // an external OAuth issuer would keep accepting the old bearer for minutes.
  await a.unsafe('DELETE FROM public.fedizen_connections WHERE user_id=$1::uuid',[ownerA]);
  assert.equal((await witness(b,ownerA,hash(tokenA),ga))[0].current,false);
  assert.equal((await witness(b,ownerB,hash(tokenB),gb))[0].current,true);

  await a.unsafe("INSERT INTO public.fedizen_connections(user_id,access_token,scope) VALUES ($1::uuid,$2::text,'read')",[ownerA,tokenA]);
  const [newRow] = await a.unsafe('SELECT cache_generation FROM public.fedizen_connections WHERE user_id=$1::uuid',[ownerA]);
  assert.notEqual(newRow.cache_generation,ga);
  assert.equal((await witness(b,ownerA,hash(tokenA),ga))[0].current,false);
  assert.equal((await witness(b,ownerA,hash(tokenA),newRow.cache_generation))[0].current,true);

  // The prior generation-CAS test deliberately leaves an older, narrower
  // trigger installed. The ACTUAL new OAuth callback explicitly upserts a
  // fresh consent UUID even when the issuer returns the same bearer/handle.
  // Assert that behavior, not an unconditional trigger that may be replaced.
  const consentAgain = '77777777-7777-4777-8777-777777777777';
  await b.unsafe("UPDATE public.fedizen_connections SET access_token=$2::text,scope='read',cache_generation=$3::uuid WHERE user_id=$1::uuid",[ownerA,tokenA,consentAgain]);
  const [newer] = await a.unsafe('SELECT cache_generation FROM public.fedizen_connections WHERE user_id=$1::uuid',[ownerA]);
  assert.equal(newer.cache_generation,consentAgain);
  assert.notEqual(newer.cache_generation,newRow.cache_generation);
  assert.equal((await witness(b,ownerA,hash(tokenA),newRow.cache_generation))[0].current,false);
  assert.equal((await witness(b,ownerA,hash(tokenA),newer.cache_generation))[0].current,true);
  assert.equal((await witness(a,ownerB,hash(tokenB),gb))[0].current,true);
  console.log('PASS: service ACL, two SQL sessions, immediate disconnect, owner isolation and same-bearer consent generation');
} finally {
  await Promise.allSettled([a.end({timeout:3}),b.end({timeout:3})]);
}
