/**
 * Two actual OS processes + disposable PostgreSQL, production owner batch
 * and REST dispatch code, synthetic provider transport. Never runs against
 * a hosted database or Fedizen. No live credentials, no user data.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { performance } from 'node:perf_hooks';
import postgres from 'postgres';
import { safeDisposablePostgresUrl } from './disposable-postgres-url.mjs';

const url = process.env.ATLAS_MIGRATION_TEST_DATABASE_URL;
if (!url || !safeDisposablePostgresUrl(url)) throw Error('DISPOSABLE_POSTGRES_REQUIRED');
const A = '00000000-0000-4000-8000-000000000061';
const B = '00000000-0000-4000-8000-000000000062';
const G1 = '00000000-0000-4000-8000-000000000071';
const G2 = '00000000-0000-4000-8000-000000000072';
const G3 = '00000000-0000-4000-8000-000000000073';
const token = (owner: string) => owner === A ? 'synthetic-process-a' : 'synthetic-process-b';
const db = () => postgres(url, { max: 1, prepare: false, connect_timeout: 3, idle_timeout: 3 });
type Event = { phase: string; egress?: number; ok?: boolean; checks?: number; sqlMs?: number };
const emit = (event: Event) => console.log('ATLAS_PROCESS_TEST ' + JSON.stringify(event));

function deadline<T>(promise: Promise<T>, ms = 8000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(Error('PROCESS_TEST_DEADLINE')), ms);
  })]).finally(() => clearTimeout(timer));
}

async function worker(owner: string, generation: string, mode: string) {
  assert.ok([A,B].includes(owner));
  assert.ok([G1,G2,G3].includes(generation));
  assert.ok(['before','inflight','normal'].includes(mode));
  const sql = db();
  const stdin = createInterface({ input: process.stdin });
  const commands = stdin[Symbol.asyncIterator]();
  const go = async () => {
    const next = await deadline(commands.next());
    assert.equal(next.value, 'GO');
  };
  let egress = 0, checks = 0, sqlMs = 0;
  // Absolutely no external network: only one synthetic provider route is allowed.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    assert.equal(target, 'https://fedizen.net/api/v1/timelines/home?limit=20');
    egress++;
    if (mode === 'inflight') { emit({ phase:'inflight' }); await go(); }
    return new Response('[]', { status: 200, headers: { 'content-type':'application/json' } });
  }) as typeof fetch;
  try {
    const { beginOwnerReadBatch } = await import('../src/lib/fedizen-owner-batch-witness.server');
    const { ownerPersonalRead } = await import('../src/lib/owner-personal-read.server');
    const { fedizenGet } = await import('../src/lib/fedizen.server');
    const result = await ownerPersonalRead(owner, { access_token:token(owner), cache_generation:generation }, async () => {
      if (mode === 'before') { emit({phase:'preflight'}); await go(); }
      const res = await fedizenGet(token(owner), '/api/v1/timelines/home?limit=20', {freshProvider:true});
      if (res.status !== 200) throw Error('READ_REFUSED');
      return res.data;
    }, (o,g) => beginOwnerReadBatch(o,g,async (id,digest,gen) => {
      checks++;
      const started = performance.now();
      try {
        return await sql.begin(async tx => {
          await tx.unsafe('SET LOCAL ROLE service_role');
          await tx.unsafe("SET LOCAL statement_timeout = '2500ms'");
          const [row] = await tx.unsafe('SELECT public.atlas_fedizen_grant_matches($1::uuid,$2::text,$3::uuid) AS current',[id,digest,gen]);
          return row?.current === true;
        });
      } finally { sqlMs += performance.now() - started; }
    },true));
    emit({phase:'result',ok:result.ok,egress,checks,sqlMs:Math.round(sqlMs*100)/100});
  } finally { stdin.close(); process.stdin.pause(); await sql.end({timeout:2}); }
}

type Running = { child: ChildProcessWithoutNullStreams; event: () => Promise<Event>; go: () => void; close: () => void; done: Promise<number|null> };
const live = new Set<Running>();
function launch(owner: string, generation: string, mode: string): Running {
  // Deliberate env allowlist: never inherit production credentials or verified flags.
  const child = spawn(process.execPath,[import.meta.path,'--worker',owner,generation,mode],{
    env: { PATH:process.env.PATH, ATLAS_MIGRATION_TEST_DATABASE_URL:url },
    stdio:['pipe','pipe','pipe'],
  });
  const reader = createInterface({ input:child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  // Drain stderr without echoing potential internal errors/credentials.
  child.stderr.resume();
  const done = new Promise<number|null>((resolve,reject)=>{
    child.once('error',reject); child.once('exit',resolve);
  });
  void done.catch(()=>{});
  const running: Running = {
    child, done,
    event: () => deadline((async()=>{
      for (;;) {
        const line = await lines.next();
        if (line.done) throw Error('PROCESS_TEST_PREMATURE_EXIT');
        if (line.value.startsWith('ATLAS_PROCESS_TEST ')) return JSON.parse(line.value.slice(19));
      }
    })()),
    go: () => { child.stdin.write('GO\n'); },
    close: () => { reader.close(); child.stdin.end(); if (child.exitCode === null) child.kill('SIGKILL'); },
  };
  live.add(running);
  return running;
}
async function finish(w: Running, expected: {ok:boolean;egress:number}) {
  const result = await w.event();
  assert.equal(result.phase,'result');
  assert.equal(result.ok,expected.ok);
  assert.equal(result.egress,expected.egress);
  assert.ok((result.checks ?? 0)>=1);
  w.child.stdin.end();
  assert.equal(await deadline(w.done),0);
  w.close(); live.delete(w);
  return { checks:result.checks, sqlMs:result.sqlMs, egress:result.egress, ok:result.ok };
}

async function main() {
  const sql = db();
  try {
    // Plain PostgreSQL's fixture role is NOLOGIN without Supabase's normal
    // service_role BYPASSRLS/table privileges. Reproduce the verified hosted
    // role ONLY in this disposable test database; do not alter production.
    await sql.unsafe('ALTER ROLE service_role BYPASSRLS');
    await sql.unsafe('GRANT SELECT ON public.fedizen_connections TO service_role');
    await sql.unsafe('INSERT INTO auth.users(id) VALUES ($1::uuid),($2::uuid)',[A,B]);
    await sql.unsafe("INSERT INTO public.fedizen_connections(user_id,access_token,scope,cache_generation) VALUES ($1::uuid,$2,'read',$3::uuid),($4::uuid,$5,'read',$6::uuid)",[A,token(A),G1,B,token(B),G2]);
    const old = launch(A,G1,'before');
    assert.equal((await old.event()).phase,'preflight');
    const other = launch(B,G2,'normal');
    // Canonical withdrawal in parent process while old owner A is paused.
    await sql.unsafe('DELETE FROM public.fedizen_connections WHERE user_id=$1::uuid',[A]);
    old.go();
    const denied = await finish(old,{ok:false,egress:0});
    const unaffected = await finish(other,{ok:true,egress:1});
    // Same bearer new generation, fresh process. No old generation cache authority.
    await sql.unsafe("INSERT INTO public.fedizen_connections(user_id,access_token,scope,cache_generation) VALUES ($1::uuid,$2,'read',$3::uuid)",[A,token(A),G3]);
    const staleRestart = await finish(launch(A,G1,'normal'),{ok:false,egress:0});
    const inFlight = launch(A,G3,'inflight');
    assert.equal((await inFlight.event()).phase,'inflight');
    await sql.unsafe('DELETE FROM public.fedizen_connections WHERE user_id=$1::uuid',[A]);
    inFlight.go();
    const withheld = await finish(inFlight,{ok:false,egress:1});
    console.log(JSON.stringify({test:'disposable OS-process boundary',denied,unaffected,staleRestart,withheld}));
    console.log('PASS: independent runtime processes + SQL witness, withdrawal before dispatch, in-flight response withheld, same-bearer restart, unrelated owner unaffected');
  } finally {
    for (const w of live) w.close();
    await Promise.allSettled([...live].map(w=>deadline(w.done,2000)));
    await sql.unsafe('DELETE FROM auth.users WHERE id IN ($1::uuid,$2::uuid)',[A,B]).catch(()=>{});
    await sql.end({timeout:2});
  }
}
try {
  if (process.argv[2]==='--worker') await worker(process.argv[3]!,process.argv[4]!,process.argv[5]!);
  else await main();
} catch (error) {
  // All fixture IDs/tokens are synthetic. Report only bounded diagnostic
  // categories, not error bodies, SQL, connection strings or environment.
  const e = error as {name?: string; code?: string; actual?: unknown; expected?: unknown};
  console.error('FAIL: disposable distributed owner process acceptance', {name:e.name,code:e.code,
    ...(typeof e.actual === 'boolean' || typeof e.actual === 'number' || ['preflight','inflight','result'].includes(String(e.actual)) ? {actual:e.actual} : {}),
    ...(typeof e.expected === 'boolean' || typeof e.expected === 'number' || ['preflight','inflight','result'].includes(String(e.expected)) ? {expected:e.expected} : {})});
  process.exitCode=1;
}
