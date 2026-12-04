import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { safeDisposablePostgresUrl } from './disposable-postgres-url.mjs';

const url = process.env.ATLAS_MIGRATION_TEST_DATABASE_URL;
if (!safeDisposablePostgresUrl(url)) throw Error('DISPOSABLE_POSTGRES_REQUIRED');
const writer = postgres(url, { max: 1, prepare: false, connect_timeout: 3 });
const reader = postgres(url, { max: 1, prepare: false, connect_timeout: 3 });
const A = '00000000-0000-4000-8000-000000000091';
const B = '00000000-0000-4000-8000-000000000092';
const sql = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const snapshot = async (db, owner, rev = null) => (await db.unsafe(
  'SELECT public.atlas_blocklist_snapshot($1::uuid,$2::text) AS snapshot', [owner, rev]
))[0].snapshot;
try {
  // Dedicated workflow database; guard rejects non-disposable URLs.
  await writer.unsafe(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    GRANT USAGE ON SCHEMA public TO service_role, anon, authenticated;
  `);
  await writer.unsafe(sql('supabase/migrations/20261126030000_blocked_servers.sql'));
  await writer.unsafe(sql('supabase/reviewed-not-applied/atlas_blocklist_snapshot.sql'));
  await writer.unsafe('INSERT INTO auth.users(id) VALUES ($1::uuid),($2::uuid)', [A,B]);
  await reader.unsafe('SET ROLE service_role');
  const emptyA = await snapshot(reader,A);
  const emptyB = await snapshot(reader,B);
  assert.match(emptyA.revision,/^[a-f0-9]{64}$/);
  assert.notEqual(emptyA.revision,emptyB.revision);
  assert.deepEqual(emptyA.domains,[]);
  assert.deepEqual(await snapshot(reader,A,emptyA.revision),{revision:emptyA.revision,unchanged:true});
  assert.deepEqual(await snapshot(reader,A,emptyB.revision),emptyA);
  await writer.begin(async tx => {
    await tx.unsafe("INSERT INTO public.atlas_blocked_servers(user_id,domain) VALUES ($1::uuid,'z.example'),($1::uuid,'a.example')",[A]);
    assert.deepEqual(await snapshot(reader,A,emptyA.revision),{revision:emptyA.revision,unchanged:true});
  });
  const changed = await snapshot(reader,A,emptyA.revision);
  assert.deepEqual(changed.domains,['a.example','z.example']);
  assert.equal(changed.unchanged,false);
  assert.notEqual(changed.revision,emptyA.revision);
  assert.deepEqual(await snapshot(reader,B,emptyB.revision),{revision:emptyB.revision,unchanged:true});
  await assert.rejects(writer.begin(async tx => {
    await tx.unsafe('DELETE FROM public.atlas_blocked_servers WHERE user_id=$1::uuid',[A]);
    throw Error('rollback fixture');
  }),/rollback fixture/);
  assert.deepEqual(await snapshot(reader,A,changed.revision),{revision:changed.revision,unchanged:true});
  await writer.unsafe("DELETE FROM public.atlas_blocked_servers WHERE user_id=$1::uuid",[A]);
  await writer.unsafe("INSERT INTO public.atlas_blocked_servers(user_id,domain) SELECT $1::uuid,'s'||n||'.example' FROM generate_series(1,10000) n",[A]);
  const cap = await snapshot(reader,A);
  assert.equal(cap.domains.length,10000);
  assert.deepEqual(await snapshot(reader,A,cap.revision),{revision:cap.revision,unchanged:true});
  await writer.unsafe("INSERT INTO public.atlas_blocked_servers(user_id,domain) VALUES ($1::uuid,'excess.example')",[A]);
  assert.equal(await snapshot(reader,A,cap.revision),null);
  assert.equal(await snapshot(reader,null),null);
  await reader.unsafe('RESET ROLE');
  for (const role of ['anon','authenticated']) {
    await reader.unsafe('SET ROLE '+role);
    try { await assert.rejects(snapshot(reader,A),e=>e?.code==='42501'); }
    finally { await reader.unsafe('RESET ROLE'); }
  }
  const [acl] = await reader.unsafe("SELECT prosecdef FROM pg_proc WHERE oid='public.atlas_blocklist_snapshot(uuid,text)'::regprocedure");
  assert.equal(acl.prosecdef,false);
  console.log('PASS: atomic owner-scoped conditional blocklist snapshot, two connections, rollback, cap, service-only ACL');
} finally { await Promise.allSettled([reader.end({timeout:3}),writer.end({timeout:3})]); }
