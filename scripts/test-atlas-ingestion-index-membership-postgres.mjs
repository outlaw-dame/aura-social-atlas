import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import postgres from 'postgres';
import {safeDisposablePostgresUrl} from './disposable-postgres-url.mjs';
const url=process.env.ATLAS_MIGRATION_TEST_DATABASE_URL;
if(!safeDisposablePostgresUrl(url))throw Error('DISPOSABLE_POSTGRES_REQUIRED');
const a=postgres(url,{max:1,prepare:false,connect_timeout:3}),b=postgres(url,{max:1,prepare:false,connect_timeout:3});
const cfg='a'.repeat(64),other='b'.repeat(64),topic='https://relay.fedi.buzz/tag/technology',niche='https://relay.fedi.buzz/tag/gardening',instance='https://relay.fedi.buzz/instance/example.org';
const hash=s=>createHash('sha256').update(s).digest('hex');
const row=n=>({objectId:'https://example.org/posts/'+n,actorId:'https://example.org/users/a',handle:'a@example.org',statusId:'id'+n,observedAt:new Date().toISOString()});
const initial={anchor:null,head:null,cursor:null,pages:0,gap:false};
const unlock=()=>a.unsafe("UPDATE public.atlas_lookup_cache SET value=value||jsonb_build_object('lease_until',clock_timestamp()-interval '1 second','next_at',clock_timestamp()-interval '1 second') WHERE kind='ingestion'");
const claim=async(db,c=cfg)=>(await db.unsafe('SELECT public.atlas_ingestion_claim($1) AS v',[c]))[0].v;
const finish=async(db,t,rows,observations,c=cfg,versioned=true)=>(await db.unsafe('SELECT public.'+(versioned?'atlas_ingestion_index_finish_versioned':'atlas_ingestion_index_finish')+'($1,$2::uuid,$3::jsonb,false,$4::jsonb,$5::jsonb) AS v',[c,t,rows===null?null:db.json(rows),rows===null?null:db.json(initial),db.json(observations)]))[0].v;
const read=async(db,keys,relay=null,origin=null,c=cfg)=>(await db.unsafe('SELECT public.atlas_ingestion_index_membership($1,$2::jsonb,$3,$4) AS v',[c,db.json(keys),relay,origin]))[0].v;
const head=async()=> (await a.unsafe('SELECT * FROM public.atlas_ingestion_index_head'))[0];
const x=row(1),y=row(2),kx=hash(x.objectId),ky=hash(y.objectId);
const obs=(candidate,relayActors)=>({candidate:{...candidate,observedAt:new Date().toISOString()},relayActors});
const sample=async(observations,rows=[],c=cfg,versioned=true)=>{await unlock();const t=await claim(b,c);assert.ok(t);assert.equal(await finish(b,t,rows,observations,c,versioned),true);};
try{
  // Dedicated workflow service: fresh disposable database and two connections.
  await a.unsafe('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS; GRANT USAGE ON SCHEMA public TO service_role,anon,authenticated');
  for(const p of ['supabase/migrations/20261125000000_lookup_cache.sql','supabase/reviewed-not-applied/atlas_ingestion_snapshot.sql','supabase/reviewed-not-applied/atlas_ingestion_index.sql','supabase/reviewed-not-applied/atlas_ingestion_revision.sql','supabase/reviewed-not-applied/atlas_ingestion_change_journal.sql','supabase/reviewed-not-applied/atlas_ingestion_index_membership.sql'])
    await a.unsafe(readFileSync(new URL('../'+p,import.meta.url),'utf8'));
  await b.unsafe('SET ROLE service_role');
  assert.equal(await read(b,[kx]),null);
  // First successful versioned sample, indexed object y NOT in rolling pool.
  const t=await claim(b);assert.ok(t);assert.equal(await finish(b,t,[x],[obs(x,[topic,niche,instance]),obs(y,[topic])]),true);
  const old=await read(b,[kx,ky]),oldTopic=await read(b,[kx,ky],topic),oldNiche=await read(b,[kx],niche),oldInstance=await read(b,[kx,ky],instance),oldOrigin=await read(b,[kx,ky],null,'example.org'),h1=await head();
  assert.equal(old.members.length,2);assert.equal(oldTopic.members.length,2);assert.equal(oldNiche.members.length,1);assert.equal(oldInstance.members.length,1);assert.equal(oldOrigin.members.length,2);
  assert.equal(old.revision,h1.revision);assert.notEqual(oldNiche.members[0].continuity,oldTopic.members.find(m=>m.identity===kx).continuity);
  assert.equal((await read(b,[kx,ky],null,'other.org')).members.length,0);
  for(const bad of [[],[kx,kx],['bad'],[kx,ky,'1'.repeat(64),'2'.repeat(64)]])assert.equal(await read(b,bad),null);
  assert.equal(await read(b,[kx],topic,'example.org'),null);assert.equal(await read(b,[kx],'https://evil.org/tag/a'),null);assert.equal(await read(b,[kx],null,null,other),null);
  // An uncommitted writer and its index head are invisible to another connection.
  await unlock();const txTicket=await claim(b);assert.ok(txTicket);
  await assert.rejects(a.begin(async tx=>{
    assert.equal(await finish(tx,txTicket,[],[obs(x,[topic,niche])]),true);
    assert.deepEqual(await read(b,[kx,ky]),old);
    throw Error('rollback-index-head');
  }),/rollback-index-head/);
  assert.deepEqual(await head(),h1);
  assert.equal(await finish(b,txTicket,[],[obs(x,[topic,niche])]),true);
  const next=await read(b,[kx,ky]);assert.notEqual(next.revision,old.revision);
  assert.deepEqual(next.members.map(m=>m.continuity),old.members.map(m=>m.continuity));
  assert.equal((await head()).epoch,h1.epoch);
  // Expired source reinserted under the same object has a new source marker.
  await a.unsafe("UPDATE public.atlas_ingestion_sources SET seen_at=clock_timestamp()-interval '25 hours' WHERE relay_actor=$1",[niche]);
  assert.equal((await read(b,[kx],niche)).members.length,0);
  await sample([obs(x,[niche])]);
  const newNiche=await read(b,[kx],niche);assert.equal(newNiche.members.length,1);assert.notEqual(newNiche.members[0].continuity,oldNiche.members[0].continuity);
  assert.equal((await read(b,[kx],topic)).members[0].continuity,oldTopic.members.find(m=>m.identity===kx).continuity);
  // Eviction/reinsertion of an object changes its generation even with exact URI.
  await a.unsafe("UPDATE public.atlas_ingestion_objects SET seen_at=clock_timestamp()-interval '25 hours' WHERE object_key=decode($1,'hex')",[ky]);
  assert.equal((await read(b,[ky])).members.length,0);
  await sample([obs(y,[topic])]);
  assert.notEqual((await read(b,[ky])).members[0].continuity,old.members.find(m=>m.identity===ky).continuity);
  // Conflicting native status identity is quarantined, not a new generation.
  await sample([obs({...x,statusId:'conflict'},[topic])]);assert.equal((await read(b,[kx])).members.length,0);
  // Nonversioned success invalidates head; next versioned write starts new epoch.
  const beforeGap=await read(b,[ky]);await sample([],[],cfg,false);assert.equal(await read(b,[ky]),null);
  await sample([obs(y,[topic])]);assert.notEqual((await read(b,[ky])).members[0].continuity,beforeGap.members[0].continuity);
  const beforeExpiry=await read(b,[ky]);await a.unsafe("UPDATE public.atlas_lookup_cache SET value=value||jsonb_build_object('snapshot_until',clock_timestamp()-interval '1 second') WHERE kind='ingestion'");
  assert.equal(await read(b,[ky]),null);await sample([obs(y,[topic])]);assert.notEqual((await read(b,[ky])).members[0].continuity,beforeExpiry.members[0].continuity);
  // Failed sample doesn't extend the index head or mutate continuity.
  const beforeFailure=await read(b,[ky]);await unlock();const failed=await claim(b);assert.ok(failed);assert.equal(await finish(b,failed,null,[]),true);assert.deepEqual(await read(b,[ky]),beforeFailure);
  await sample([obs(y,[topic])],[],other);assert.equal(await read(b,[ky]),null);assert.equal((await read(b,[ky],null,null,other)).members.length,1);
  assert.equal((await a.unsafe('SELECT count(*)::int AS n FROM public.atlas_ingestion_index_head'))[0].n,1);
  await b.unsafe('RESET ROLE');
  for(const role of ['anon','authenticated']){
    await b.unsafe('SET ROLE '+role);
    try{await assert.rejects(read(b,[ky]),e=>e.code==='42501');await assert.rejects(b.unsafe('SELECT * FROM public.atlas_ingestion_index_head'),e=>e.code==='42501');await assert.rejects(finish(b,t,[],[]),e=>e.code==='42501');}
    finally{await b.unsafe('RESET ROLE');}
  }
  console.log('PASS: exact indexed membership outside rolling pool, source/origin scopes, atomic head, rollback, eviction/reinsertion, conflict, epoch rotation, failed sample, configuration isolation and ACL');
}finally{await Promise.allSettled([a.end({timeout:3}),b.end({timeout:3})]);}
