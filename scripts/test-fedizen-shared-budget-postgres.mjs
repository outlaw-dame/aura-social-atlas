/** Production SQL, disposable-DB only: two-session Fedizen minute admission. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { safeDisposablePostgresUrl } from './disposable-postgres-url.mjs';

const url = process.env.ATLAS_MIGRATION_TEST_DATABASE_URL;
if (!safeDisposablePostgresUrl(url)) throw Error('DISPOSABLE_DATABASE_REQUIRED');
const a = postgres(url, { max: 1, prepare: false, connect_timeout: 3 });
const b = postgres(url, { max: 1, prepare: false, connect_timeout: 3 });
const sig = 'public.atlas_fedizen_budget_claim(text,text,integer)';
const coolSig = 'public.atlas_fedizen_budget_cooldown(text,integer)';
const claim = (session, kind, cls, limit=54) =>
  session.unsafe('SELECT * FROM public.atlas_fedizen_budget_claim($1::text,$2::text,$3::integer)', [kind,cls,limit]);
try {
  const ddl = readFileSync(new URL('../supabase/migrations/20261201091500_fedizen_shared_instance_budget.sql', import.meta.url), 'utf8');
  await a.unsafe(ddl);
  await b.unsafe(ddl); // idempotent replay must not reset spent windows
  for (const signature of [sig, coolSig]) {
    const [roles] = await a.unsafe("SELECT has_function_privilege('service_role',$1,'EXECUTE') AS service, has_function_privilege('anon',$1,'EXECUTE') AS anon, has_function_privilege('authenticated',$1,'EXECUTE') AS member", [signature]);
    assert.equal(roles.service, true);
    assert.equal(roles.anon, false);
    assert.equal(roles.member, false);
    const [fn] = await a.unsafe('SELECT prosecdef FROM pg_proc WHERE oid=$1::regprocedure', [signature]);
    assert.equal(fn.prosecdef, false);
  }
  const [table] = await a.unsafe("SELECT has_table_privilege('service_role','public.atlas_fedizen_shared_budget','SELECT,INSERT,UPDATE') AS service, has_table_privilege('anon','public.atlas_fedizen_shared_budget','SELECT') AS anon, has_table_privilege('authenticated','public.atlas_fedizen_shared_budget','SELECT') AS member, (SELECT relrowsecurity FROM pg_class WHERE oid='public.atlas_fedizen_shared_budget'::regclass) AS rls");
  assert.equal(table.service, true);
  assert.equal(table.anon, false);
  assert.equal(table.member, false);
  assert.equal(table.rls, true);

  // Independent SQL sessions issue 80 concurrent claims for one provider IP.
  const results = await Promise.all(Array.from({length:80},(_,i) =>
    claim(i%2?a:b,'rest','priority')));
  assert.equal(results.filter(rows=>rows[0]?.admitted===true).length,54);
  assert.equal(results.filter(rows=>rows[0]?.admitted===false).length,26);
  assert.ok(results.filter(rows=>!rows[0]?.admitted).every(rows =>
    Number.isInteger(rows[0].wait_ms)&&rows[0].wait_ms>=1&&rows[0].wait_ms<=60000));
  const [state] = await a.unsafe("SELECT cardinality(sent_at) AS counted FROM public.atlas_fedizen_shared_budget WHERE kind='rest'");
  assert.equal(state.counted,54);
  assert.equal((await claim(b,'graphql','priority'))[0].admitted,true);
  for(const cls of ['ordinary','detail','background'])
    assert.equal((await claim(a,'rest',cls))[0].admitted,false);
  await b.unsafe("SELECT public.atlas_fedizen_budget_cooldown('graphql',5000)");
  const [cool] = await claim(a,'graphql','priority');
  assert.equal(cool.admitted,false);
  assert.ok(cool.wait_ms>0 && cool.wait_ms<=5000);
  for(const [kind,cls,limit] of [
    ['private','priority',54],['rest','unbounded',54],['rest','ordinary',55],['rest','priority',0],
  ]) await assert.rejects(claim(a,kind,cls,limit), e=>e.code==='22023');
  const [after] = await b.unsafe("SELECT cardinality(sent_at) AS counted FROM public.atlas_fedizen_shared_budget WHERE kind='rest'");
  assert.equal(after.counted,54);
  console.log('PASS: two SQL sessions share 54 REST slots; separate GraphQL; cooldown; ACL; invalid arguments');
} finally {
  await Promise.allSettled([a.end({timeout:3}),b.end({timeout:3})]);
}
