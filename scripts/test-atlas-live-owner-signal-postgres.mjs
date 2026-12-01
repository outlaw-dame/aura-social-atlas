/**
 * Integration: two independent SQL sessions, the EXACT production migration,
 * role ACL, one-row-per-active-owner bound and committed change lifecycle.
 * Purely disposable localhost database, NEVER an actual Supabase project.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { safeDisposablePostgresUrl } from './disposable-postgres-url.mjs';

const url = process.env.ATLAS_MIGRATION_TEST_DATABASE_URL;
if (!safeDisposablePostgresUrl(url)) throw Error('DISPOSABLE_POSTGRES_REQUIRED');
const writer = postgres(url, { max: 1, prepare: false, connect_timeout: 3 });
const replica = postgres(url, { max: 1, prepare: false, connect_timeout: 3 });
const A = '00000000-0000-4000-8000-000000000021';
const B = '00000000-0000-4000-8000-000000000022';
const genA2 = '22222222-2222-4222-8222-222222222222';
const genA3 = '33333333-3333-4333-8333-333333333333';
const ddl = readFileSync(
  new URL('../supabase/migrations/20261201233000_atlas_live_owner_grant_signals.sql', import.meta.url),
  'utf8',
);
const rows = (db) => db.unsafe(
  'SELECT owner_id,consent_generation,event_nonce FROM public.atlas_live_owner_grant_signals WHERE owner_id IN ($1::uuid,$2::uuid) ORDER BY owner_id',
  [A,B],
);
try {
  // Supabase provides this publication; disposable PostgreSQL does not.
  await writer.unsafe('CREATE PUBLICATION supabase_realtime');
  await writer.unsafe('INSERT INTO auth.users(id) VALUES ($1::uuid),($2::uuid) ON CONFLICT DO NOTHING',[A,B]);
  await writer.unsafe('DELETE FROM public.fedizen_connections WHERE user_id IN ($1::uuid,$2::uuid)',[A,B]);
  await writer.unsafe(
    "INSERT INTO public.fedizen_connections(user_id,access_token,scope) VALUES ($1::uuid,'synthetic-a','read'),($2::uuid,'synthetic-b','read')",
    [A,B],
  );
  const canonical = await replica.unsafe('SELECT user_id,cache_generation FROM public.fedizen_connections WHERE user_id IN ($1::uuid,$2::uuid) ORDER BY user_id',[A,B]);
  assert.equal(canonical.length,2);

  await writer.unsafe(ddl);
  const original = await rows(replica);
  assert.equal(original.length,2,'backfill must create one signal per connected owner');
  assert.equal(original[0].consent_generation,canonical[0].cache_generation);
  assert.equal(original[1].consent_generation,canonical[1].cache_generation);
  const columns = await replica.unsafe(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='atlas_live_owner_grant_signals' ORDER BY column_name",
  );
  assert.deepEqual(columns.map(x=>x.column_name),['consent_generation','event_nonce','owner_id'],
    'signal MUST NOT include a bearer, bearer hash or private account content');
  const [security] = await replica.unsafe(
    "SELECT relrowsecurity AS rls FROM pg_class WHERE oid='public.atlas_live_owner_grant_signals'::regclass",
  );
  assert.equal(security.rls,true);
  const [acl] = await replica.unsafe(
    "SELECT has_table_privilege('anon','public.atlas_live_owner_grant_signals','SELECT') AS anon, has_table_privilege('authenticated','public.atlas_live_owner_grant_signals','SELECT') AS member, has_table_privilege('service_role','public.atlas_live_owner_grant_signals','SELECT') AS service",
  );
  assert.deepEqual({anon:acl.anon,member:acl.member,service:acl.service},{anon:false,member:false,service:true});
  const [fn] = await replica.unsafe(
    "SELECT prosecdef FROM pg_proc WHERE oid='public.atlas_live_owner_grant_changed()'::regprocedure",
  );
  assert.equal(fn.prosecdef,false,'canonical trigger MUST be security invoker');

  const published=await replica.unsafe(
    "SELECT tablename FROM pg_publication_tables WHERE pubname='supabase_realtime'",
  );
  assert.deepEqual(published.map(x=>x.tablename),['atlas_live_owner_grant_signals'],
    'only the token-FREE signal, not fedizen_connections, may be published');
  const [fk] = await replica.unsafe(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid='public.atlas_live_owner_grant_signals'::regclass AND contype='f'",
  );
  assert.match(fk.def,/ON DELETE CASCADE/);

  // Rotating A's OAuth consent generates a new revision inside the exact
  // PostgreSQL UPDATE transaction. B retains its prior row and event_nonce.
  const bBefore=original.find(x=>x.owner_id===B);
  await writer.unsafe(
    "UPDATE public.fedizen_connections SET access_token='synthetic-a-new',cache_generation=$2::uuid WHERE user_id=$1::uuid",
    [A,genA2],
  );
  let after=await rows(replica);
  assert.equal(after.length,2);
  const a2=after.find(x=>x.owner_id===A);
  // The existing canonical generation trigger may replace the explicitly
  // supplied value when the bearer changes; assert the COMMITTED authority.
  const [canonicalA2] = await replica.unsafe(
    'SELECT cache_generation FROM public.fedizen_connections WHERE user_id=$1::uuid',
    [A],
  );
  assert.equal(a2.consent_generation, canonicalA2.cache_generation);
  assert.notEqual(a2.consent_generation,original.find(x=>x.owner_id===A).consent_generation);
  assert.notEqual(a2.event_nonce,original.find(x=>x.owner_id===A).event_nonce);
  assert.deepEqual(after.find(x=>x.owner_id===B),bBefore);

  // A provider that issued the SAME bearer is still a new consent: never
  // reuse the previous generation or the old private Durable Stream.
  await writer.unsafe(
    "UPDATE public.fedizen_connections SET cache_generation=$2::uuid WHERE user_id=$1::uuid",
    [A,genA3],
  );
  after=await rows(replica);
  const [canonicalA3] = await replica.unsafe(
    'SELECT cache_generation FROM public.fedizen_connections WHERE user_id=$1::uuid',
    [A],
  );
  assert.equal(after.find(x=>x.owner_id===A).consent_generation,canonicalA3.cache_generation);
  assert.notEqual(after.find(x=>x.owner_id===A).consent_generation,a2.consent_generation);
  assert.notEqual(after.find(x=>x.owner_id===A).event_nonce,a2.event_nonce);

  // Updating the bearer MUST always emit a fresh nonce. The existing
  // canonical consent-generation trigger may also rotate the generation
  // automatically; assert only authoritative DB equality, not an assumed
  // trigger ordering.
  const beforeSameGen=after.find(x=>x.owner_id===A);
  await writer.unsafe(
    "UPDATE public.fedizen_connections SET access_token='synthetic-a-third' WHERE user_id=$1::uuid",
    [A],
  );
  after=await rows(replica);
  const [actual] = await replica.unsafe(
    'SELECT cache_generation FROM public.fedizen_connections WHERE user_id=$1::uuid',
    [A],
  );
  assert.equal(after.find(x=>x.owner_id===A).consent_generation,actual.cache_generation);
  assert.notEqual(after.find(x=>x.owner_id===A).event_nonce,beforeSameGen.event_nonce);

  // Canonical DELETE and signal-row DELETE are ONE transaction; independent
  // readers see both withdrawn simultaneously, never a lingering row.
  await writer.unsafe('DELETE FROM public.fedizen_connections WHERE user_id=$1::uuid',[A]);
  const gone=await rows(replica);
  assert.equal(gone.length,1);
  assert.equal(gone[0].owner_id,B);
  assert.deepEqual(gone[0],bBefore);
  assert.equal((await replica.unsafe('SELECT count(*)::int AS n FROM public.fedizen_connections WHERE user_id=$1::uuid',[A]))[0].n,0);

  // The table cannot accumulate a durable history per user: active owners
  // have exactly one signal row and retired owners have zero.
  const [bound]=await replica.unsafe(
    "SELECT (SELECT count(*)::int FROM public.atlas_live_owner_grant_signals) AS signals, (SELECT count(*)::int FROM public.fedizen_connections) AS grants",
  );
  assert.equal(bound.signals,bound.grants);
  console.log('PASS: committed token-free owner-grant changes, exact production trigger, service-only ACL and independent DB sessions');
} finally {
  await Promise.allSettled([writer.end({timeout:3}),replica.end({timeout:3})]);
}
