/**
 * Production SQL, disposable-DB only: class-tagged shared Fedizen budget across two independent sessions.
 *  - migration keeps every existing timestamp and the cooldown;
 *  - mixed-class traffic: 40 ordinary + 8 detail, the strict priority reserve, detail's and background's own caps,
 *    background's ceiling, REST/GraphQL lane separation, cooldown;
 *  - the SQL admission matches the per-process pool (src/lib/fedizen-instance-budget.ts) for the same sequence, so
 *    the two limiters can't drift.
 *
 * Run: ATLAS_MIGRATION_TEST_DATABASE_URL=postgres://...@localhost:5432/atlas_migration_test
 *      bun scripts/test-fedizen-shared-budget-classes-postgres.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { safeDisposablePostgresUrl } from './disposable-postgres-url.mjs';
import { FedizenInstanceBudget, FEDIZEN_INSTANCE_BUDGET } from '../src/lib/fedizen-instance-budget.ts';

const url = process.env.ATLAS_MIGRATION_TEST_DATABASE_URL;
if (!safeDisposablePostgresUrl(url)) throw Error('DISPOSABLE_DATABASE_REQUIRED');
const a = postgres(url, { max: 1, prepare: false, connect_timeout: 3, onnotice: () => {} });
const b = postgres(url, { max: 1, prepare: false, connect_timeout: 3, onnotice: () => {} });
const sql = name => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');
const claim = (s, kind, cls, limit = 54) =>
  s.unsafe('SELECT * FROM public.atlas_fedizen_budget_claim($1::text,$2::text,$3::integer)', [kind, cls, limit]).then(r => r[0]);
const fresh = () => a.unsafe('DELETE FROM public.atlas_fedizen_shared_budget');
/** n claims of one class, alternating sessions, all at once. */
const burst = async (n, kind, cls) => (await Promise.all(Array.from({ length: n }, (_, i) => claim(i % 2 ? a : b, kind, cls)))).filter(r => r.admitted).length;
const held = async kind => (await a.unsafe('SELECT sent_class FROM public.atlas_fedizen_shared_budget WHERE kind=$1', [kind]))[0]?.sent_class ?? [];

try {
  // 1. Migration preserves what the old schema already counted, and its cooldown. Start from the old schema, also
  //    when this disposable database already ran this script.
  await a.unsafe(`ALTER TABLE IF EXISTS public.atlas_fedizen_shared_budget
    DROP CONSTRAINT IF EXISTS atlas_fedizen_shared_budget_class_aligned, DROP COLUMN IF EXISTS sent_class`);
  await a.unsafe(sql('20261201091500_fedizen_shared_instance_budget.sql'));
  await fresh();
  for (let i = 0; i < 12; i++) assert.equal((await claim(i % 2 ? a : b, 'rest', 'ordinary')).admitted, true);
  await b.unsafe("SELECT public.atlas_fedizen_budget_cooldown('graphql', 30000)");
  const [before] = await a.unsafe("SELECT sent_at FROM public.atlas_fedizen_shared_budget WHERE kind='rest'");
  const [coolBefore] = await a.unsafe("SELECT cooling_until FROM public.atlas_fedizen_shared_budget WHERE kind='graphql'");
  const next = sql('20261202060000_fedizen_shared_budget_classes.sql');
  await a.unsafe(next);
  await b.unsafe(next); // idempotent replay
  const [after] = await a.unsafe("SELECT sent_at, sent_class FROM public.atlas_fedizen_shared_budget WHERE kind='rest'");
  const [coolAfter] = await a.unsafe("SELECT cooling_until FROM public.atlas_fedizen_shared_budget WHERE kind='graphql'");
  assert.deepEqual(after.sent_at.map(String), before.sent_at.map(String), 'timestamps preserved');
  assert.deepEqual(after.sent_class, Array(12).fill('priority'), 'legacy entries count against every ceiling, no own share');
  assert.equal(String(coolAfter.cooling_until), String(coolBefore.cooling_until), 'cooldown preserved');
  const cooling = await claim(a, 'graphql', 'priority');
  assert.equal(cooling.admitted, false);
  assert.ok(cooling.wait_ms > 0 && cooling.wait_ms <= 30000);
  await assert.rejects(a.unsafe("UPDATE public.atlas_fedizen_shared_budget SET sent_class = ARRAY[]::text[] WHERE kind='rest'"), e => e.code === '23514');

  // ACL and SECURITY INVOKER unchanged.
  const sig = 'public.atlas_fedizen_budget_claim(text,text,integer)';
  const [roles] = await a.unsafe("SELECT has_function_privilege('service_role',$1,'EXECUTE') AS service, has_function_privilege('anon',$1,'EXECUTE') AS anon, has_function_privilege('authenticated',$1,'EXECUTE') AS member, (SELECT prosecdef FROM pg_proc WHERE oid=$1::regprocedure) AS definer", [sig]);
  assert.deepEqual({ ...roles }, { service: true, anon: false, member: false, definer: false });

  // 2. 40 ordinary + 8 detail: all go; then the strict priority reserve.
  await fresh();
  assert.equal(await burst(40, 'rest', 'ordinary'), 40);
  assert.equal(await burst(8, 'rest', 'detail'), 8, 'detail is not starved by ordinary traffic (#390)');
  assert.equal((await claim(a, 'rest', 'detail')).admitted, false, 'ordinary+detail stop at limit - reserve');
  assert.equal((await claim(b, 'rest', 'ordinary')).admitted, false);
  assert.equal((await claim(b, 'rest', 'background')).admitted, false);
  assert.equal(await burst(10, 'rest', 'priority'), 6, 'the reserve is priority’s alone');
  assert.equal((await held('rest')).length, 54);

  // 3. Detail's own cap: 32 of 54, while ordinary still finds room up to 48.
  await fresh();
  assert.equal(await burst(40, 'rest', 'detail'), 32);
  assert.equal(await burst(20, 'rest', 'ordinary'), 16);

  // 4. Background: its own cap (10), and its ceiling (36 in the whole window).
  await fresh();
  assert.equal(await burst(20, 'rest', 'background'), 10);
  await fresh();
  assert.equal(await burst(30, 'rest', 'ordinary'), 30);
  assert.equal(await burst(10, 'rest', 'background'), 6, 'background stops when the window is 2/3 full');
  assert.equal(await burst(20, 'rest', 'ordinary'), 12, 'what people wait for still finds room');

  // 5. Lanes are separate; cooldown is per lane.
  await fresh();
  assert.equal(await burst(60, 'rest', 'priority'), 54);
  assert.equal((await claim(a, 'graphql', 'detail')).admitted, true);
  await b.unsafe("SELECT public.atlas_fedizen_budget_cooldown('graphql', 5000)");
  assert.equal((await claim(a, 'graphql', 'priority')).admitted, false);

  // 6. Parity with the per-process pool for the same order of requests.
  const order = [];
  for (let i = 0; i < 120; i++) order.push(['ordinary', 'detail', 'background', 'priority', 'detail', 'ordinary', 'background'][(i * 5 + (i >> 3)) % 7]);
  await fresh();
  const local = new FedizenInstanceBudget({ ...FEDIZEN_INSTANCE_BUDGET, perWindow: 54 });
  const now = Date.now();
  const fromSql = [], fromLocal = [];
  for (const [i, cls] of order.entries()) {
    fromSql.push((await claim(i % 2 ? a : b, 'rest', cls)).admitted);
    fromLocal.push(local.take(cls, now) === 0);
  }
  assert.deepEqual(fromSql, fromLocal, 'SQL and per-process admission agree request by request');
  assert.equal(fromSql.filter(Boolean).length, 54);

  for (const [kind, cls, limit] of [['private', 'priority', 54], ['rest', 'unbounded', 54], ['rest', 'ordinary', 55], ['rest', 'priority', 0]])
    await assert.rejects(claim(a, kind, cls, limit), e => e.code === '22023');
  console.log('PASS: class-tagged shared budget — migration keeps timestamps and cooldown; 40 ordinary + 8 detail; priority reserve; detail and background shares; background ceiling; lanes; cooldown; parity with the per-process pool');
} finally {
  await Promise.allSettled([a.end({ timeout: 3 }), b.end({ timeout: 3 })]);
}
