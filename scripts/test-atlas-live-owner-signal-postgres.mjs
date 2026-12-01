/**
 * Disposable two-session PostgreSQL acceptance for Atlas private grant
 * Broadcast. The private Realtime service is emulated by ONE transactional
 * SQL insert in a fake realtime.send, not by a production network/WebSocket.
 * No connection to any live Supabase/Fedizen project is permitted.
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
const forcedGeneration = '44444444-4444-4444-8444-444444444444';
const ddl = readFileSync(
  new URL('../supabase/migrations/20261201233000_atlas_live_owner_grant_signals.sql', import.meta.url),
  'utf8',
);
const eventRows = db => db.unsafe(
  'SELECT event,topic,private,payload FROM realtime.messages ORDER BY id',
);
const connection = (db, owner) => db.unsafe(
  'SELECT cache_generation,access_token FROM public.fedizen_connections WHERE user_id=$1::uuid',
  [owner],
);
const assertEvent = (v, owner, oldGeneration) => {
  assert.equal(v.event, 'retire');
  assert.equal(v.topic, 'atlas-server-owner-grant-changes');
  assert.equal(v.private, true);
  assert.deepEqual(Object.keys(v.payload).sort(), ['owner_id','previous_generation'],
    'broadcast payload must never include bearer, token hash or personal data');
  assert.equal(v.payload.owner_id, owner);
  assert.equal(v.payload.previous_generation, oldGeneration);
};
try {
  // Supabase has these resources; a disposable plain PostgreSQL service
  // does not. The stub reproduces transactional INSERT, not delivery.
  await writer.unsafe('CREATE SCHEMA realtime');
  await writer.unsafe(`
    CREATE TABLE realtime.messages (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      payload jsonb NOT NULL, event text NOT NULL,
      topic text NOT NULL, private boolean NOT NULL
    );
    ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA realtime TO service_role;
    GRANT SELECT, INSERT ON realtime.messages TO service_role;
    CREATE FUNCTION realtime.send(jsonb,text,text,boolean)
    RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path=''
    AS $atlas$
      INSERT INTO realtime.messages(payload,event,topic,private)
        VALUES ($1,$2,$3,$4)
    $atlas$;
    GRANT EXECUTE ON FUNCTION realtime.send(jsonb,text,text,boolean)
      TO service_role;
  `);
  await writer.unsafe('INSERT INTO auth.users(id) VALUES ($1::uuid),($2::uuid) ON CONFLICT DO NOTHING', [A,B]);
  await writer.unsafe(
    "INSERT INTO public.fedizen_connections(user_id,access_token,scope) VALUES ($1::uuid,'synthetic-a','read'),($2::uuid,'synthetic-b','read')",
    [A,B],
  );
  const [initialA] = await connection(replica,A);
  const [initialB] = await connection(replica,B);
  await writer.unsafe(ddl);
  assert.equal((await eventRows(replica)).length,0,'INSERT is NOT a revocation');
  const [trg] = await replica.unsafe(
    "SELECT prosecdef FROM pg_proc WHERE oid='public.atlas_live_owner_grant_broadcast()'::regprocedure"
  );
  assert.equal(trg.prosecdef,false,'trigger must be SECURITY INVOKER');
  const [rls] = await replica.unsafe(
    "SELECT relrowsecurity FROM pg_class WHERE oid='realtime.messages'::regclass"
  );
  assert.equal(rls.relrowsecurity,true,'Realtime messages RLS must remain enabled');
  const [acl] = await replica.unsafe(
    "SELECT has_function_privilege('service_role','public.atlas_live_owner_grant_broadcast()','EXECUTE') AS svc, has_function_privilege('authenticated','public.atlas_live_owner_grant_broadcast()','EXECUTE') AS member, has_function_privilege('anon','public.atlas_live_owner_grant_broadcast()','EXECUTE') AS anon"
  );
  assert.deepEqual({svc:acl.svc,member:acl.member,anon:acl.anon},
    {svc:true,member:false,anon:false});
  const [policy] = await replica.unsafe(
    "SELECT permissive, roles::text AS roles, cmd,qual FROM pg_policies WHERE schemaname='realtime' AND tablename='messages' AND policyname='atlas_restrict_owner_grant_broadcast'"
  );
  assert.equal(policy.permissive,'RESTRICTIVE');
  assert.equal(policy.cmd,'SELECT');
  assert.match(policy.roles,/authenticated/);
  assert.match(policy.qual,/atlas-server-owner-grant-changes/);
  assert.equal((await replica.unsafe(
    "SELECT count(*)::int AS n FROM pg_publication_tables WHERE tablename='fedizen_connections'"
  ))[0].n,0,'never replicate the bearer-bearing connection table');
  assert.equal((await replica.unsafe(
    "SELECT count(*)::int AS n FROM pg_class WHERE relname='atlas_live_owner_grant_signals'"
  ))[0].n,0,'no signal history or owner-ID data table');

  // A's consent changes: the SQL trigger sends exactly one old-generation
  // hint, inside the committed row transaction, visible to replica B.
  await writer.unsafe(
    "UPDATE public.fedizen_connections SET access_token='synthetic-a-new',cache_generation=$2::uuid WHERE user_id=$1::uuid",
    [A,forcedGeneration],
  );
  let events=await eventRows(replica);
  assert.equal(events.length,1);
  assertEvent(events[0],A,initialA.cache_generation);
  const [aNew] = await connection(replica,A);
  assert.notEqual(aNew.cache_generation,initialA.cache_generation);
  assert.equal((await connection(replica,B))[0].cache_generation,initialB.cache_generation);

  // A reconsents with the SAME bearer but a fresh generation: still retire
  // the previous consent, regardless of pre-existing BEFORE trigger order.
  await writer.unsafe(
    "UPDATE public.fedizen_connections SET cache_generation=$2::uuid WHERE user_id=$1::uuid",
    [A,forcedGeneration === aNew.cache_generation
      ? '55555555-5555-4555-8555-555555555555' : forcedGeneration],
  );
  events=await eventRows(replica);
  assert.equal(events.length,2);
  assertEvent(events[1],A,aNew.cache_generation);
  const [aReconsent] = await connection(replica,A);
  assert.notEqual(aReconsent.cache_generation,aNew.cache_generation);

  // A no-generation bearer mutation is not legitimate OAuth consent but is
  // still a change to its old authorization and MUST signal retirement.
  await writer.unsafe(
    "UPDATE public.fedizen_connections SET access_token='synthetic-a-third' WHERE user_id=$1::uuid", [A],
  );
  events=await eventRows(replica);
  assert.equal(events.length,3);
  assertEvent(events[2],A,aReconsent.cache_generation);
  const [aBeforeDelete] = await connection(replica,A);

  // An aborted transaction MUST NOT deliver its signal or withdraw the grant.
  await assert.rejects(writer.begin(async tx => {
    await tx.unsafe("UPDATE public.fedizen_connections SET access_token='rollback-only' WHERE user_id=$1::uuid",[A]);
    throw Error('synthetic rollback');
  }),/synthetic rollback/);
  assert.equal((await eventRows(replica)).length,3);
  assert.deepEqual((await connection(replica,A))[0],aBeforeDelete);

  // Canonical DELETE and the PRIVATE broadcast insert commit atomically.
  await writer.unsafe('DELETE FROM public.fedizen_connections WHERE user_id=$1::uuid',[A]);
  events=await eventRows(replica);
  assert.equal(events.length,4);
  assertEvent(events[3],A,aBeforeDelete.cache_generation);
  assert.equal((await connection(replica,A)).length,0);
  assert.deepEqual((await connection(replica,B))[0],initialB);

  // The SQL test's local message log is only a Realtime stub and not
  // evidence of live delivery. Actual Supabase owns retention/cleanup.
  console.log('PASS: exact private Broadcast trigger, two SQL sessions, rollback, token-free payload, RLS, owner isolation');
} finally {
  await Promise.allSettled([writer.end({timeout:3}),replica.end({timeout:3})]);
}
