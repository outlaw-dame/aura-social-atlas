import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import postgres from 'postgres';
import {createHash} from 'node:crypto';
import {safeDisposablePostgresUrl} from './disposable-postgres-url.mjs';
const url=process.env.ATLAS_MIGRATION_TEST_DATABASE_URL;
if(!safeDisposablePostgresUrl(url))throw Error('DISPOSABLE_POSTGRES_REQUIRED');
const a=postgres(url,{max:1,prepare:false,connect_timeout:3}),b=postgres(url,{max:1,prepare:false,connect_timeout:3});
const cfg='a'.repeat(64),other='b'.repeat(64);
const hash=s=>createHash('sha256').update(s).digest('hex');
const row=(n,statusId='id'+n)=>({objectId:'https://example.org/'+n,actorId:'https://example.org/users/a',handle:'a@example.org',statusId,observedAt:'2026-12-04T00:00:00Z'});
const progress={anchor:null,head:null,cursor:null,pages:0,gap:false};
const claim=async(db,c=cfg)=>(await db.unsafe('SELECT public.atlas_ingestion_claim($1) AS v',[c]))[0].v;
const finish=async(db,t,rows,c=cfg)=>(await db.unsafe('SELECT public.atlas_ingestion_finish($1,$2::uuid,$3::jsonb,false,$4::jsonb) AS v',[c,t,rows===null?null:db.json(rows),rows===null?null:db.json(progress)]))[0].v;
const read=async(db,after,c=cfg)=>(await db.unsafe('SELECT public.atlas_ingestion_change_after($1,$2) AS v',[c,after]))[0].v;
const revision=async(db,c=cfg)=>(await db.unsafe('SELECT public.atlas_ingestion_revision($1) AS v',[c]))[0].v;
const versioned=async(db,c=cfg)=>(await db.unsafe('SELECT public.atlas_ingestion_snapshot_with_revision($1) AS v',[c]))[0].v;
const unlock=()=>a.unsafe("UPDATE public.atlas_lookup_cache SET value=value||jsonb_build_object('lease_until',clock_timestamp()-interval '1 second','next_at',clock_timestamp()-interval '1 second') WHERE kind='ingestion'");
const count=async()=> (await a.unsafe('SELECT count(*)::int AS n FROM public.atlas_ingestion_change_journal'))[0].n;
try{
  await a.unsafe('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS; GRANT USAGE ON SCHEMA public TO service_role,anon,authenticated');
  for(const p of ['supabase/migrations/20261125000000_lookup_cache.sql','supabase/reviewed-not-applied/atlas_ingestion_snapshot.sql','supabase/reviewed-not-applied/atlas_ingestion_revision.sql','supabase/reviewed-not-applied/atlas_ingestion_change_journal.sql','supabase/reviewed-not-applied/atlas_ingestion_snapshot_with_revision.sql'])
    await a.unsafe(readFileSync(new URL('../'+p,import.meta.url),'utf8'));
  await b.unsafe('SET ROLE service_role');
  assert.equal(await read(b,null),null);assert.equal(await versioned(b),null);
  const t=await claim(b);assert.ok(t);
  assert.equal(await count(),0);
  assert.equal(await finish(b,t,[row(1),row(2)]),true);
  const r1=await revision(b);assert.match(r1,/^[a-f0-9]{64}$/);
  const v1=await versioned(b);assert.equal(v1.revision,r1);assert.deepEqual(v1.candidates,[row(1),row(2)]);assert.equal(v1.limited,false);
  assert.ok(Number.isSafeInteger(v1.expiresAt)&&v1.expiresAt>Date.now()&&v1.expiresAt<=Date.now()+305000);
  assert.deepEqual(await read(b,null),{state:'reset',revision:r1});
  assert.deepEqual(await read(b,r1),{state:'current',revision:r1});
  await unlock();
  const t2=await claim(b);assert.ok(t2);
  // An independently connected reader cannot see a rolled-back change.
  await assert.rejects(a.begin(async tx=>{
    assert.equal(await finish(tx,t2,[row(2,'edited'),row(3)]),true);
    assert.equal(await revision(b),r1);assert.deepEqual(await versioned(b),v1);
    assert.deepEqual(await read(b,r1),{state:'current',revision:r1});
    throw Error('rollback-fixture');
  }),/rollback-fixture/);
  assert.equal(await count(),1);
  assert.equal(await finish(b,t2,[row(2,'edited'),row(3)]),true);
  const r2=await revision(b);
  assert.notEqual(r2,r1);const v2=await versioned(b);assert.equal(v2.revision,r2);assert.deepEqual(v2.candidates,[row(2,'edited'),row(3)]);
  assert.deepEqual(await read(b,r1),{state:'delta',previous:r1,revision:r2,changes:{add:[hash(row(3).objectId)],change:[hash(row(2).objectId)],remove:[hash(row(1).objectId)]}});
  await unlock();const bad=await claim(b);assert.ok(bad);
  assert.equal(await finish(b,bad,null),true);
  assert.equal(await revision(b),r2);assert.equal(await count(),2);
  await unlock();const refresh=await claim(b);assert.ok(refresh);
  assert.equal(await finish(b,refresh,[{...row(2,'edited'),observedAt:'2026-12-04T01:00:00Z'},row(3)]),true);
  const r3=await revision(b);
  assert.deepEqual(await read(b,r2),{state:'delta',previous:r2,revision:r3,changes:{add:[],change:[],remove:[]}});
  for(let i=0;i<33;i++){await unlock();const next=await claim(b);assert.ok(next);assert.equal(await finish(b,next,[row(3),row(i+10)]),true);}
  assert.equal(await count(),32);
  assert.equal((await read(b,r1)).state,'reset');
  await unlock();const switched=await claim(b,other);assert.ok(switched);
  assert.equal(await finish(b,switched,[],other),true);
  assert.equal(await count(),1);assert.equal(await read(b,r3),null);
  assert.equal((await read(b,r3,other)).state,'reset');
  await a.unsafe("UPDATE public.atlas_lookup_cache SET value=value||jsonb_build_object('snapshot_until',clock_timestamp()-interval '1 second') WHERE kind='ingestion'");
  assert.equal(await read(b,null,other),null);assert.equal(await versioned(b,other),null);assert.equal(await count(),1);
  await b.unsafe('RESET ROLE');
  for(const role of ['anon','authenticated']){
    await b.unsafe('SET ROLE '+role);
    try{await assert.rejects(versioned(b),e=>e.code==='42501');await assert.rejects(read(b,null),e=>e.code==='42501');await assert.rejects(b.unsafe('SELECT * FROM public.atlas_ingestion_change_journal'),e=>e.code==='42501');}
    finally{await b.unsafe('RESET ROLE');}
  }
  console.log('PASS: atomic journal, rollback isolation, exact identity changes, bounded retention, reset, atomic versioned membership, expiry and ACL');
}finally{await Promise.allSettled([a.end({timeout:3}),b.end({timeout:3})]);}
