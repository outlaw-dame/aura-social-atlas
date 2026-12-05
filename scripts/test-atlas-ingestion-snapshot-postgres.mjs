import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { safeDisposablePostgresUrl } from './disposable-postgres-url.mjs';
const url=process.env.ATLAS_MIGRATION_TEST_DATABASE_URL;
if (!safeDisposablePostgresUrl(url)) throw Error('DISPOSABLE_POSTGRES_REQUIRED');
const a=postgres(url,{max:1,prepare:false,connect_timeout:3});
const b=postgres(url,{max:1,prepare:false,connect_timeout:3});
const A='a'.repeat(64), B='b'.repeat(64);
const sql=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const claim=async(db,c)=>(await db.unsafe('SELECT public.atlas_ingestion_claim($1) AS v',[c]))[0].v;
const initial={anchor:null,head:null,cursor:null,pages:0,gap:false};
const pending={anchor:'old',head:'new',cursor:'next',pages:6,gap:false};
const finish=async(db,c,t,rows,progress=initial,limited=false)=>(await db.unsafe('SELECT public.atlas_ingestion_finish($1,$2::uuid,$3::jsonb,$4,$5::jsonb) AS v',[c,t,rows===null?null:db.json(rows),limited,rows===null?null:db.json(progress)]))[0].v;
const progress=async(db,c,t)=>(await db.unsafe('SELECT public.atlas_ingestion_progress($1,$2::uuid) AS v',[c,t]))[0].v;
const snapshot=async(db,c)=>(await db.unsafe('SELECT public.atlas_ingestion_snapshot($1) AS v',[c]))[0].v;
const row={objectId:'https://mastodon.social/1',actorId:'https://mastodon.social/users/a',handle:'a@mastodon.social',statusId:'native1',observedAt:'2026-12-04T00:00:00Z'};
const expire=()=>a.unsafe("UPDATE public.atlas_lookup_cache SET value=value||jsonb_build_object('lease_until',clock_timestamp()-interval '1 second','next_at',clock_timestamp()-interval '1 second') WHERE kind='ingestion'");
try {
  await a.unsafe('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS; GRANT USAGE ON SCHEMA public TO service_role,anon,authenticated');
  await a.unsafe(sql('supabase/migrations/20261125000000_lookup_cache.sql'));
  await a.unsafe(sql('supabase/reviewed-not-applied/atlas_ingestion_snapshot.sql'));
  await a.unsafe(sql('supabase/reviewed-not-applied/atlas_ingestion_index.sql'));
  await b.unsafe('SET ROLE service_role');
  const tickets=await Promise.all([claim(a,A),claim(b,A)]);
  assert.equal(tickets.filter(Boolean).length,1);
  const t=tickets.find(Boolean);
  assert.equal(await claim(b,B),null);
  assert.equal(await snapshot(b,A),null);
  assert.deepEqual(await progress(b,A,t),{candidates:[],limited:false,progress:initial});
  assert.equal(await progress(b,B,t),null);
  assert.equal(await finish(b,A,t,[{...row,content:'forbidden'}]),false);
  assert.equal(await finish(b,A,t,[row,row]),false);
  assert.equal(await finish(b,B,t,[row]),false);
  assert.equal(await finish(b,A,t,[row],{...pending,pages:60},true),false);
  assert.equal(await finish(b,A,t,[row],{...pending,head:null},true),false);
  const pool=Array.from({length:240},(_,i)=>({...row,objectId:'https://mastodon.social/'+i,statusId:'native'+i}));
  // Pad within the compact 48KB budget until JSONB whitespace crosses the
  // previous 50KB SQL ceiling; prove that the actual row still fits.
  const pad=47_800-Buffer.byteLength(JSON.stringify(pool));
  assert.ok(pad>=0);
  pool.forEach((v,i)=>{v.objectId+='x'.repeat(Math.floor(pad/pool.length)+(i<pad%pool.length?1:0));});
  assert.ok(Buffer.byteLength(JSON.stringify(pool))<=48_000);
  const bytes=(await a.unsafe('SELECT octet_length($1::jsonb::text) AS n',[a.json(pool)]))[0].n;
  assert.ok(bytes>50_000 && bytes<=53_000);
  assert.equal(await finish(b,A,t,pool,pending,true),true);
  assert.deepEqual(await snapshot(b,A),{candidates:pool,limited:true});
  assert.ok((await a.unsafe("SELECT pg_column_size(value) AS n FROM public.atlas_lookup_cache WHERE kind='ingestion'"))[0].n<=65536);
  assert.equal(await progress(b,A,t),null);
  assert.equal(await snapshot(b,B),null);
  assert.equal(await claim(b,A),null);
  assert.equal(await finish(b,A,t,[]),false);
  await expire();
  const old=await claim(b,A); assert.ok(old);
  await expire();
  const fresh=await claim(a,A); assert.ok(fresh); assert.notEqual(old,fresh);
  assert.equal(await progress(b,A,old),null);
  assert.deepEqual(await progress(b,A,fresh),{candidates:pool,limited:true,progress:pending});
  assert.equal(await finish(b,A,old,[]),false);
  assert.equal(await finish(b,A,fresh,null),true);
  assert.deepEqual(await snapshot(b,A),{candidates:pool,limited:true});
  assert.equal(await claim(b,A),null);
  await expire();
  const changed=await claim(b,B); assert.ok(changed);
  assert.equal(await snapshot(b,A),null);
  assert.equal(await snapshot(b,B),null);
  assert.equal(await finish(b,B,changed,[]),true);
  assert.deepEqual(await snapshot(b,B),{candidates:[],limited:false});
  await a.unsafe("UPDATE public.atlas_lookup_cache SET value=value||jsonb_build_object('snapshot_until',clock_timestamp()-interval '1 second') WHERE kind='ingestion'");
  assert.equal(await snapshot(b,B),null);
  await b.unsafe('RESET ROLE');
  for(const role of ['anon','authenticated']) {
    await b.unsafe('SET ROLE '+role);
    try { await assert.rejects(claim(b,A),e=>e.code==='42501'); await assert.rejects(snapshot(b,A),e=>e.code==='42501'); await assert.rejects(progress(b,A,t),e=>e.code==='42501'); }
    finally { await b.unsafe('RESET ROLE'); }
  }
  // Index completion and checkpoint update are one transaction.
  const indexFinish=async(db,c,t,rows,observations)=>(await db.unsafe(
    'SELECT public.atlas_ingestion_index_finish($1,$2::uuid,$3::jsonb,false,$4::jsonb,$5::jsonb) AS v',
    [c,t,db.json(rows),db.json(initial),db.json(observations)]))[0].v;
  const indexPage=async(db,c,relay=null,origin=null,limit=20,before=null)=>(await db.unsafe(
    'SELECT public.atlas_ingestion_index_page($1,$2,$3,$4,$5::text,$6) AS v',
    [c,relay,origin,limit,before?.seenAt??null,before?.key??null]))[0].v;
  const topic='https://relay.fedi.buzz/tag/technology', niche='https://relay.fedi.buzz/tag/gardening';
  const instance='https://relay.fedi.buzz/instance/mastodon.social';
  const identities=Array.from({length:4},(_,i)=>({...row,objectId:'https://mastodon.social/index/'+i,statusId:'index'+i,observedAt:new Date().toISOString()}));
  const obs=identities.map((candidate,i)=>({candidate,relayActors:i===0?[topic,niche,instance]:[topic]}));
  await expire();
  const it=await claim(a,B);assert.ok(it);
  await b.unsafe('SET ROLE service_role');
  assert.equal(await indexFinish(b,B,it,identities,[{...obs[0],relayActors:['https://evil.org/tag/a']}]),false);
  assert.deepEqual((await progress(b,B,it)).progress,initial);
  assert.equal(await indexFinish(b,B,it,identities,obs),true);
  assert.equal(await indexFinish(b,B,it,identities,obs),false);
  assert.equal(await indexPage(b,A),null);
  const firstPage=await indexPage(b,B,topic,null,2);
  assert.equal(firstPage.candidates.length,2);assert.ok(firstPage.next);assert.equal(firstPage.limited,true);
  const secondPage=await indexPage(b,B,topic,null,2,firstPage.next);
  assert.equal(secondPage.candidates.length,2);assert.equal(secondPage.next,null);
  assert.equal(new Set([...firstPage.candidates,...secondPage.candidates].map(v=>v.objectId)).size,4);
  assert.deepEqual((await indexPage(b,B,niche)).candidates,[identities[0]]);
  assert.deepEqual((await indexPage(b,B,instance)).candidates,[identities[0]]);
  assert.equal((await indexPage(b,B,null,'mastodon.social')).candidates.length,4);
  assert.equal((await indexPage(b,B,null,'fosstodon.org')).candidates.length,0);
  assert.equal(await indexPage(b,B,topic,'mastodon.social'),null);
  assert.equal(await indexPage(b,B,null,null,41),null);
  assert.equal((await a.unsafe('SELECT count(*)::int AS n FROM public.atlas_ingestion_objects'))[0].n,4);
  assert.equal((await a.unsafe('SELECT count(*)::int AS n FROM public.atlas_ingestion_sources'))[0].n,6);
  await expire();
  const conflict=await claim(a,B);assert.ok(conflict);
  const changedIdentity={...identities[0],statusId:'conflict',observedAt:new Date().toISOString()};
  assert.equal(await indexFinish(b,B,conflict,[],[{candidate:changedIdentity,relayActors:[topic]}]),true);
  assert.equal((await indexPage(b,B,niche)).candidates.length,0);
  assert.equal((await indexPage(b,B,topic)).candidates.length,3);
  // Valid multibyte canonical URLs exceed the old 6KB JSONB constraint.
  const long={...row,objectId:'https://mastodon.social/'+'日'.repeat(2000),actorId:'https://mastodon.social/'+'語'.repeat(2000),statusId:'multibyte',observedAt:new Date().toISOString()};
  await expire();
  const longTicket=await claim(a,B);assert.ok(longTicket);
  assert.equal(await indexFinish(b,B,longTicket,[],[{candidate:long,relayActors:[instance]}]),true);
  assert.deepEqual((await indexPage(b,B,instance)).candidates,[long]);
  const port={...row,objectId:'https://MASTODON.SOCIAL:443/port',actorId:'HTTPS://Mastodon.Social:443/users/a',statusId:'port',observedAt:new Date().toISOString()};
  await expire();
  const portTicket=await claim(a,B);assert.ok(portTicket);
  assert.equal(await indexFinish(b,B,portTicket,[],[{candidate:port,relayActors:[instance]}]),true);
  assert.ok((await indexPage(b,B,instance)).candidates.some(v=>v.objectId===port.objectId));
  // A high-volume origin must not evict an older, still-live niche member.
  const quiet={...row,objectId:'https://mastodon.social/niche',statusId:'quiet',observedAt:new Date().toISOString()};
  await a.unsafe("INSERT INTO public.atlas_ingestion_objects(config,object_key,candidate,origin_host,seen_at) VALUES($1,sha256(convert_to($2,'UTF8')),$3::jsonb,'mastodon.social',clock_timestamp()-interval '2 hours')",[B,quiet.objectId,a.json(quiet)]);
  await a.unsafe("INSERT INTO public.atlas_ingestion_sources(config,object_key,relay_actor,seen_at) VALUES($1,sha256(convert_to($2,'UTF8')),$3,clock_timestamp()-interval '2 hours')",[B,quiet.objectId,niche]);
  await a.unsafe("INSERT INTO public.atlas_ingestion_objects(config,object_key,candidate,origin_host,seen_at) SELECT $1,sha256(convert_to('https://mastodon.social/bulk/'||i,'UTF8')),$2::jsonb||jsonb_build_object('objectId','https://mastodon.social/bulk/'||i,'statusId','bulk'||i),'mastodon.social',clock_timestamp()-interval '1 hour' FROM generate_series(1,10005) i",[B,a.json(quiet)]);
  await a.unsafe("INSERT INTO public.atlas_ingestion_sources(config,object_key,relay_actor,seen_at) SELECT config,object_key,'https://relay.fedi.buzz/tag/bulk'||j,seen_at FROM public.atlas_ingestion_objects CROSS JOIN generate_series(1,4) j WHERE config=$1 AND candidate->>'statusId' LIKE 'bulk%'",[B]);
  await expire();
  const capTicket=await claim(a,B);assert.ok(capTicket);
  assert.equal(await indexFinish(b,B,capTicket,[],[]),true);
  assert.equal((await a.unsafe('SELECT count(*)::int AS n FROM public.atlas_ingestion_objects'))[0].n,10000);
  assert.equal((await a.unsafe('SELECT count(*)::int AS n FROM public.atlas_ingestion_sources'))[0].n,30000);
  assert.deepEqual((await indexPage(b,B,niche)).candidates,[quiet]);
  // Force expiration of a previously observed source and the live snapshot.
  await a.unsafe("UPDATE public.atlas_ingestion_sources SET seen_at=clock_timestamp()-interval '25 hours'");
  assert.equal((await indexPage(b,B,topic)).candidates.length,0);
  await a.unsafe("UPDATE public.atlas_lookup_cache SET value=value||jsonb_build_object('snapshot_until',clock_timestamp()-interval '1 second') WHERE kind='ingestion'");
  assert.equal(await indexPage(b,B),null);
  await b.unsafe('RESET ROLE');
  for(const role of ['anon','authenticated']){
    await b.unsafe('SET ROLE '+role);
    try{
      await assert.rejects(indexPage(b,B),e=>e.code==='42501');
      await assert.rejects(indexFinish(b,B,it,[],[]),e=>e.code==='42501');
      await assert.rejects(b.unsafe('SELECT * FROM public.atlas_ingestion_objects'),e=>e.code==='42501');
      await assert.rejects(b.unsafe('SELECT * FROM public.atlas_ingestion_sources'),e=>e.code==='42501');
    }finally{await b.unsafe('RESET ROLE');}
  }
  console.log('PASS: distributed lease, atomic checkpoint, near-limit pool, source/origin keyset pages, conflict withdrawal, expiry and restricted ACL');
} finally { await Promise.allSettled([a.end({timeout:3}),b.end({timeout:3})]); }
