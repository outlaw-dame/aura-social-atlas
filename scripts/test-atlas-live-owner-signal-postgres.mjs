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
  assert.deepEqual(Object.keys(v.payload).sort(), ['id','owner_id','previous_generation'],
    'broadcast payload must only include the two application fields and generated event ID');
  assert.match(v.payload.id,/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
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
    -- Reproduce the installed Supabase function's two important traits:
    -- it adds an event UUID and SWALLOWS insert errors with a WARNING.
    CREATE FUNCTION realtime.send(jsonb,text,text,boolean)
    RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
    AS $atlas$
    DECLARE
      generated_id uuid;
      final_payload jsonb;
    BEGIN
      BEGIN
        generated_id := pg_catalog.gen_random_uuid();
        IF $1 ? 'id' THEN
          final_payload := $1;
        ELSE
          final_payload := pg_catalog.jsonb_set($1,'{id}',pg_catalog.to_jsonb(generated_id));
        END IF;
        INSERT INTO realtime.messages(payload,event,topic,private)
          VALUES (final_payload,$2,$3,$4);
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'WarnSendingBroadcastMessage: %', SQLERRM;
      END;
    END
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
    "SELECT prosecdef,pg_get_userbyid(proowner) AS owner_name FROM pg_proc WHERE oid='public.atlas_live_owner_grant_broadcast()'::regprocedure"
  );
  assert.equal(trg.prosecdef,true,'auth.users FK cascade needs narrow SECURITY DEFINER');
  assert.equal(trg.owner_name,'postgres','trigger must have explicit trusted postgres owner');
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
  const [sendPolicy] = await replica.unsafe(
    "SELECT permissive,roles::text AS roles,cmd,with_check FROM pg_policies WHERE schemaname='realtime' AND tablename='messages' AND policyname='atlas_restrict_owner_grant_broadcast_send'"
  );
  assert.equal(sendPolicy.permissive,'RESTRICTIVE');
  assert.equal(sendPolicy.cmd,'INSERT');
  assert.match(sendPolicy.roles,/authenticated/);
  assert.match(sendPolicy.with_check,/atlas-server-owner-grant-changes/);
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

  // When Supabase's daily Realtime partition is absent or the insert fails,
  // realtime.send logs WarnSendingBroadcastMessage and RETURNS normally.
  // The grant change still commits; a missing hint must NEVER be treated
  // as permission to resume an old cached bearer.
  await writer.unsafe(
    "ALTER TABLE realtime.messages ADD CONSTRAINT atlas_test_no_broadcast CHECK (topic <> 'atlas-server-owner-grant-changes') NOT VALID"
  );
  const [bBeforeFailedHint] = await connection(replica,B);
  await writer.unsafe(
    "UPDATE public.fedizen_connections SET access_token='synthetic-b-new' WHERE user_id=$1::uuid",
    [B],
  );
  const [bAfterFailedHint] = await connection(replica,B);
  assert.equal(bAfterFailedHint.access_token,'synthetic-b-new');
  assert.notEqual(bAfterFailedHint.access_token,bBeforeFailedHint.access_token);
  assert.equal((await eventRows(replica)).length,4,
    'synthetic Realtime failure must not invent a delivered hint');
  await writer.unsafe('ALTER TABLE realtime.messages DROP CONSTRAINT atlas_test_no_broadcast');

  // A future unrelated app feature might grant broad Realtime access.
  // Both RESTRICTIVE policies must still isolate this server-only topic:
  // Realtime allows a channel join with EITHER SELECT or INSERT permission.
  await writer.unsafe(`
    GRANT USAGE ON SCHEMA realtime TO authenticated;
    GRANT SELECT, INSERT ON realtime.messages TO authenticated;
    CREATE POLICY atlas_test_future_broad_read ON realtime.messages
      FOR SELECT TO authenticated USING (true);
    CREATE POLICY atlas_test_future_broad_send ON realtime.messages
      FOR INSERT TO authenticated WITH CHECK (true);
  `);
  await replica.unsafe('SET ROLE authenticated');
  try {
    const [unseen] = await replica.unsafe(
      "SELECT count(*)::int AS n FROM realtime.messages WHERE topic='atlas-server-owner-grant-changes'"
    );
    assert.equal(unseen.n,0,'future SELECT policy cannot expose owner retirement messages');
    await assert.rejects(replica.unsafe(
      "INSERT INTO realtime.messages(payload,event,topic,private) VALUES ('{}'::jsonb,'retire','atlas-server-owner-grant-changes',true)"
    ),e=>e?.code==='42501','future INSERT policy cannot forge owner retirement events');
  } finally {
    await replica.unsafe('RESET ROLE');
  }

  // Supabase's account-deletion role does NOT have realtime schema USAGE.
  // A SECURITY INVOKER trigger would block DELETE auth.users when its
  // FK cascades to the owner's Fedizen grant. The fixed, postgres-owned
  // SECURITY DEFINER trigger must preserve account deletion and issue a
  // best-effort private retirement instead.
  await writer.unsafe('CREATE ROLE supabase_auth_admin NOLOGIN');
  await writer.unsafe('GRANT USAGE ON SCHEMA auth TO supabase_auth_admin');
  await writer.unsafe('GRANT SELECT, DELETE ON auth.users TO supabase_auth_admin');
  const [priv] = await writer.unsafe(
    "SELECT has_schema_privilege('supabase_auth_admin','realtime','USAGE') AS can_use_realtime"
  );
  assert.equal(priv.can_use_realtime,false,'fixture must mimic restricted Supabase auth admin');
  const [bBeforeDeletion] = await connection(replica,B);
  await replica.unsafe('SET ROLE supabase_auth_admin');
  try {
    await replica.unsafe('DELETE FROM auth.users WHERE id=$1::uuid',[B]);
  } finally {
    await replica.unsafe('RESET ROLE');
  }
  assert.equal((await connection(writer,B)).length,0,'auth.users deletion must cascade to grant');
  const afterAuthDelete = await eventRows(writer);
  assert.equal(afterAuthDelete.length,5,'account deletion emits one committed private hint');
  assertEvent(afterAuthDelete[4],B,bBeforeDeletion.cache_generation);

  // The SQL test's message log is only a Realtime stub. It cannot certify
  // actual Supabase WebSocket subscription delivery or authorization.
  console.log('PASS: private Broadcast, 2 SQL sessions, rollback/lost hint, RLS impersonation resistance and restricted auth-admin FK cascade');
} finally {
  await Promise.allSettled([writer.end({timeout:3}),replica.end({timeout:3})]);
}
