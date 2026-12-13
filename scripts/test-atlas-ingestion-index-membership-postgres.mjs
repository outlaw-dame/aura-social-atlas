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
  for(const p of ['supabase/migrations/20261125000000_lookup_cache.sql','supabase/reviewed-not-applied/atlas_ingestion_snapshot.sql','supabase/reviewed-not-applied/atlas_ingestion_index.sql','supabase/reviewed-not-applied/atlas_ingestion_revision.sql','supabase/reviewed-not-applied/atlas_ingestion_change_journal.sql','supabase/reviewed-not-applied/atlas_ingestion_index_membership.sql','supabase/reviewed-not-applied/atlas_ingestion_relay_catalog.sql'])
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
  // A still-retained but nearly expired member bounds the evidence lifetime
  // even though the current snapshot remains live for several minutes.
  const beforeObjectTTL=await read(b,[ky]);
  await a.unsafe("UPDATE public.atlas_ingestion_objects SET seen_at=clock_timestamp()-interval '23 hours 59 minutes 30 seconds' WHERE object_key=decode($1,'hex')",[ky]);
  const nearObject=await read(b,[ky]);assert.equal(nearObject.members.length,1);assert.equal(nearObject.revision,beforeObjectTTL.revision);
  assert.equal(nearObject.members[0].continuity,beforeObjectTTL.members[0].continuity);assert.ok(nearObject.expiresAt>Date.now()&&nearObject.expiresAt<=Date.now()+31000);
  assert.ok(nearObject.expiresAt<beforeObjectTTL.expiresAt);
  await a.unsafe("UPDATE public.atlas_ingestion_objects SET seen_at=clock_timestamp() WHERE object_key=decode($1,'hex')",[ky]);
  await a.unsafe("UPDATE public.atlas_ingestion_sources SET seen_at=clock_timestamp()-interval '23 hours 59 minutes 20 seconds' WHERE relay_actor=$1",[niche]);
  const nearSource=await read(b,[kx],niche);assert.equal(nearSource.members.length,1);assert.equal(nearSource.members[0].continuity,oldNiche.members[0].continuity);
  assert.ok(nearSource.expiresAt>Date.now()&&nearSource.expiresAt<=Date.now()+41000);
  assert.ok((await read(b,[kx])).expiresAt>nearSource.expiresAt);
  console.log('PASS: indexed evidence expires no later than natural object and exact source membership TTL');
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
  // Populate the actual index to its configured object/membership caps.
  // This disposable fixture only checks the targeted read access path,
  // not end-to-end production latency or live writer throughput.
  const bulk=row(90000);
  await a.unsafe(`INSERT INTO public.atlas_ingestion_objects(config,object_key,candidate,origin_host,seen_at)
    SELECT $1,sha256(convert_to('https://example.org/bulk/'||i,'UTF8')),
      $2::jsonb||jsonb_build_object('objectId','https://example.org/bulk/'||i,'statusId','bulk'||i),
      'example.org',clock_timestamp() FROM generate_series(1,9999) i`,[other,a.json(bulk)]);
  await a.unsafe(`INSERT INTO public.atlas_ingestion_sources(config,object_key,relay_actor,seen_at)
    SELECT config,object_key,'https://relay.fedi.buzz/tag/bulk'||j,seen_at
    FROM public.atlas_ingestion_objects CROSS JOIN generate_series(1,3) j
    WHERE config=$1 AND candidate->>'statusId' LIKE 'bulk%'`,[other]);
  await a.unsafe('INSERT INTO public.atlas_ingestion_sources(config,object_key,relay_actor,seen_at) VALUES($1,decode($2,\'hex\'),$3,clock_timestamp()),($1,decode($2,\'hex\'),$4,clock_timestamp())',[other,ky,niche,instance]);
  await a.unsafe('ANALYZE public.atlas_ingestion_objects; ANALYZE public.atlas_ingestion_sources');
  assert.equal((await a.unsafe('SELECT count(*)::int AS n FROM public.atlas_ingestion_objects'))[0].n,10000);
  assert.equal((await a.unsafe('SELECT count(*)::int AS n FROM public.atlas_ingestion_sources'))[0].n,30000);
  const bulkKey=hash('https://example.org/bulk/5000'),missing=hash('https://example.org/missing');
  const atCap=await read(b,[ky,bulkKey,missing],null,null,other);
  assert.deepEqual(atCap.members.map(m=>m.identity),[ky,bulkKey].sort());
  assert.deepEqual((await read(b,[ky,bulkKey,missing],niche,null,other)).members.map(m=>m.identity),[ky]);
  const objectPlan=(await a.unsafe("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT candidate,membership_generation FROM public.atlas_ingestion_objects WHERE config=$1 AND object_key=decode($2,'hex') AND NOT conflicted AND seen_at>statement_timestamp()-interval '24 hours' LIMIT 1",[other,bulkKey]))[0]['QUERY PLAN'];
  const sourcePlan=(await a.unsafe("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT membership_generation FROM public.atlas_ingestion_sources WHERE config=$1 AND object_key=decode($2,'hex') AND relay_actor=$3 AND seen_at>statement_timestamp()-interval '24 hours' LIMIT 1",[other,bulkKey,'https://relay.fedi.buzz/tag/bulk1']))[0]['QUERY PLAN'];
  assert.match(JSON.stringify(objectPlan),/atlas_ingestion_objects_pkey/);
  assert.match(JSON.stringify(sourcePlan),/atlas_ingestion_sources_pkey/);
  console.log('PASS: targeted lookup at 10,000 objects / 30,000 memberships; exact object and source PK index plans');
  // Concurrent actual RPC characterization at the existing full cap.
  // Separate service-role connections, fixed request count, no production
  // database or new schema. Timing is observational; correctness is strict.
  const readers=Array.from({length:8},()=>postgres(url,{max:1,prepare:false,connect_timeout:3}));
  try{
    await Promise.all(readers.map(async db=>{await db.unsafe('SET ROLE service_role');await db.unsafe("SET statement_timeout='5s'");}));
    const cases=[
      {keys:[ky,bulkKey,missing],relay:null,origin:null},
      {keys:[ky,bulkKey,missing],relay:niche,origin:null},
      {keys:[ky,bulkKey,missing],relay:'https://relay.fedi.buzz/tag/bulk1',origin:null},
      {keys:[ky,bulkKey,missing],relay:null,origin:'example.org'},
      {keys:[ky,bulkKey,missing],relay:null,origin:'other.org'},
    ];
    const witness=async()=>Promise.all(cases.map(x=>read(b,x.keys,x.relay,x.origin,other)));
    const expected=await witness();
    assert.ok(expected.every(x=>x&&x.revision===atCap.revision));
    const measure=async(label,connections,witnesses)=>{
      const active=readers.slice(0,connections),total=128;
      await Promise.all(active.map(db=>read(db,cases[0].keys,null,null,other)));
      const latency=[],began=performance.now();
      await Promise.all(active.map(async(db,index)=>{
        for(let i=index;i<total;i+=connections){
          const j=i%cases.length,c=cases[j],start=performance.now();
          const result=await read(db,c.keys,c.relay,c.origin,other);
          latency.push(performance.now()-start);
          assert.deepEqual(result,witnesses[j]);
          assert.ok(result.expiresAt>Date.now());
        }
      }));
      const duration=performance.now()-began;
      assert.equal(latency.length,total);
      latency.sort((a,b)=>a-b);
      const quantile=p=>Math.round(latency[Math.ceil(p*latency.length)-1]*100)/100;
      console.log(JSON.stringify({event:'atlas.indexed_membership.concurrent',scenario:label,objects:10000,memberships:30000,connections,requests:total,p50Ms:quantile(.5),p95Ms:quantile(.95),p99Ms:quantile(.99),elapsedMs:Math.round(duration*100)/100,requestsPerSecond:Math.round(total*100000/duration)/100}));
    };
    await measure('read-only',1,expected);
    await measure('read-only',4,expected);
    await measure('read-only',8,expected);
    // Hold the real versioned writer transaction open while eight
    // independent service-role clients read the previous committed head.
    // Readers must neither see a partial new revision nor block until commit.
    await unlock();const writer=await claim(b,other);assert.ok(writer);
    await a.begin(async tx=>{
      assert.equal(await finish(tx,writer,[],[obs(y,[topic])],other,true),true);
      await measure('writer-uncommitted',8,expected);
    });
    const committed=await witness();
    assert.ok(committed.every(x=>x&&x.revision===committed[0].revision&&x.revision!==expected[0].revision));
    for(let i=0;i<cases.length;i++)assert.deepEqual(committed[i].members.map(m=>[m.identity,m.continuity]),expected[i].members.map(m=>[m.identity,m.continuity]));
    await measure('after-writer-commit',8,committed);
    console.log('PASS: concurrent indexed membership RPCs retain coherent old/new heads and exact source membership at full cap');
  }finally{await Promise.allSettled(readers.map(db=>db.end({timeout:3})));}

  // Catalog uses the same lease and commits atomically with the index.
  const catalog=async(db,c=cfg)=>(await db.unsafe('SELECT public.atlas_ingestion_relay_catalog($1) AS v',[c]))[0].v;
  const catalogFinish=async(db,t,relays,c=cfg,rows=[])=> (await db.unsafe('SELECT public.atlas_ingestion_index_finish_catalog($1,$2::uuid,$3::jsonb,false,$4::jsonb,$5::jsonb,$6::jsonb) AS v',[c,t,rows===null?null:db.json(rows),rows===null?null:db.json(initial),db.json([]),db.json(relays)]))[0].v;
  const publish=async(relays,c=cfg)=>{await unlock();const ticket=await claim(b,c);assert.ok(ticket);assert.equal(await catalogFinish(b,ticket,relays,c),true);};
  const pair=(actor,nativeId)=>({actor,nativeId});
  await publish([pair(topic,'relay1'),pair(instance,'relay2')]);
  const firstCatalog=await catalog(b);assert.equal(firstCatalog.relays.length,2);assert.equal(await catalog(b,other),null);
  await unlock();const ct=await claim(b);assert.equal(await catalogFinish(b,ct,[pair(topic,'bad/id')]),false);
  await assert.rejects(a.begin(async tx=>{assert.equal(await catalogFinish(tx,ct,[pair(topic,'relay3')]),true);assert.deepEqual(await catalog(b),firstCatalog);throw Error('rollback-catalog');}),/rollback-catalog/);
  assert.deepEqual(await catalog(b),firstCatalog);
  assert.equal(await catalogFinish(b,ct,[pair(topic,'relay3')]),true);assert.deepEqual((await catalog(b)).relays,[pair(instance,'relay2')]);
  const fourth='https://relay.fedi.buzz/tag/fourth';
  await publish([pair(fourth,'relay3')]);assert.deepEqual((await catalog(b)).relays,[pair(instance,'relay2')]);
  await publish([pair(niche,'relay2')]);assert.deepEqual((await catalog(b)).relays,[]);
  await publish([pair(topic,'relay1'),pair(instance,'relay2')]);assert.deepEqual((await catalog(b)).relays,[]);
  await sample([],[],cfg,true);assert.equal(await catalog(b),null);
  await publish([pair(topic,'relay1')]);assert.deepEqual((await catalog(b)).relays,[]);
  await a.unsafe("UPDATE public.atlas_ingestion_relay_identities SET seen_at=clock_timestamp()-interval '25 hours' WHERE native_id<>'relay1'");
  await publish([pair(topic,'relay1')]);assert.deepEqual((await catalog(b)).relays,[pair(topic,'relay1')]);
  await a.unsafe("UPDATE public.atlas_ingestion_relay_identities SET seen_at=clock_timestamp()-interval '23 hours 59 minutes 30 seconds'");
  assert.ok((await catalog(b)).expiresAt<=Date.now()+31000);
  await a.unsafe("UPDATE public.atlas_ingestion_relay_identities SET seen_at=clock_timestamp()-interval '25 hours'");assert.deepEqual((await catalog(b)).relays,[]);
  const bulkRelays=Array.from({length:128},(_,i)=>pair('https://relay.fedi.buzz/tag/cat'+i,'catalog'+i));
  await publish(bulkRelays.slice(0,120));await publish(bulkRelays.slice(120));
  assert.equal((await catalog(b)).relays.length,128);
  await publish([pair(topic,'relay1')]);assert.equal(await catalog(b),null);
  assert.ok(await read(b,[kx]));
  await publish([pair(topic,'relay1')]);assert.equal(await catalog(b),null);
  assert.equal((await a.unsafe('SELECT count(*)::int AS n FROM public.atlas_ingestion_relay_identities'))[0].n,0);
  await publish([pair(instance,'relay2')],other);assert.equal(await catalog(b),null);assert.equal((await catalog(b,other)).relays.length,1);
  console.log('PASS: atomic relay catalog lease, rollback, transitive identity ambiguity, old-writer gap, TTL, overflow quarantine and configuration isolation');
  await b.unsafe('RESET ROLE');
  for(const role of ['anon','authenticated']){
    await b.unsafe('SET ROLE '+role);
    try{await assert.rejects(catalog(b),e=>e.code==='42501');await assert.rejects(b.unsafe('SELECT * FROM public.atlas_ingestion_relay_identities'),e=>e.code==='42501');await assert.rejects(catalogFinish(b,t,[]),e=>e.code==='42501');await assert.rejects(read(b,[ky]),e=>e.code==='42501');await assert.rejects(b.unsafe('SELECT * FROM public.atlas_ingestion_index_head'),e=>e.code==='42501');await assert.rejects(finish(b,t,[],[]),e=>e.code==='42501');}
    finally{await b.unsafe('RESET ROLE');}
  }
  console.log('PASS: exact indexed membership outside rolling pool, source/origin scopes, atomic head, rollback, eviction/reinsertion, conflict, epoch rotation, failed sample, configuration isolation and ACL');
}finally{await Promise.allSettled([a.end({timeout:3}),b.end({timeout:3})]);}
