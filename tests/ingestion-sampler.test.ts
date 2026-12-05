import { describe, expect, test } from 'bun:test';
import { ingestionConfig, ingestionGrantAllowed, sampleIngestionPages, IngestionSampler } from '../src/lib/ingestion-sampler.server';

const env = {
  ATLAS_INGESTION_SAMPLE: 'verified',
  ATLAS_INGESTION_CONSENT: 'enabled',
  ATLAS_INGESTION_OWNER_ID: '12345678-1234-4234-8234-123456789abc',
  ATLAS_INGESTION_HANDLE: 'ingestion@fedizen.net',
  ATLAS_INGESTION_RELAY_ACTORS: 'https://relay.fedi.buzz/tag/technology,https://relay.fedi.buzz/instance/mastodon.social',
};
const at = '2026-12-04T00:00:00Z';
describe('bounded ingestion sampler', () => {
  test('requires explicit exact config and dedicated read-only grant', () => {
    const config = ingestionConfig(env)!;
    expect(config.subscriptions.size).toBe(2);
    expect(ingestionGrantAllowed(config,{account_handle:'ingestion',scope:'read'})).toBe(true);
    for (const scope of ['read write follow','read write:follows','read:statuses','',undefined])
      expect(ingestionGrantAllowed(config,{account_handle:'ingestion',scope})).toBe(false);
    expect(ingestionGrantAllowed(config,{account_handle:'someone',scope:'read'})).toBe(false);
    for (const input of ['https://other.org/tag/technology','https://relay.fedi.buzz/tag/Tech','https://relay.fedi.buzz/instance/foo..bar','https://relay.fedi.buzz/tag/technology?x=1','https://relay.fedi.buzz/language/en'])
      expect(ingestionConfig({...env,ATLAS_INGESTION_RELAY_ACTORS:input})).toBeNull();
    expect(ingestionConfig({...env,ATLAS_INGESTION_SAMPLE:undefined})).toBeNull();
  });
  test('up to 128 approved sources without changing individual follows',()=>{
    const actors=Array.from({length:128},(_,i)=>'https://relay.fedi.buzz/tag/topic'+i);
    expect(ingestionConfig({...env,ATLAS_INGESTION_RELAY_ACTORS:actors.join(',')})?.subscriptions.size).toBe(128);
    expect(ingestionConfig({...env,ATLAS_INGESTION_RELAY_ACTORS:[...actors,'https://relay.fedi.buzz/tag/extra'].join(',')})).toBeNull();
  });
  test('six pages bootstrap and incremental checkpoint resumes across cycles', async()=>{
    let calls:string[]=[];
    const read=async(path:string)=>{
      calls.push(path);const n=calls.length;
      return {status:200,data:[{id:'wrapper'+n}],next:'cursor'+n};
    };
    const initial=await sampleIngestionPages(read,new Set(),at);
    expect(calls).toHaveLength(6);
    expect(initial).toMatchObject({state:'ready',limited:true,progress:{anchor:'wrapper1',cursor:null,pages:0,gap:false}});
    if(initial.state!=='ready')throw Error('initial');
    calls=[];
    const next=await sampleIngestionPages(async path=>{
      calls.push(path);return {status:200,data:[{id:'new'+calls.length}],next:'n'+calls.length};
    },new Set(),at,initial.progress);
    expect(calls).toHaveLength(6);
    expect(next).toMatchObject({state:'ready',limited:true,progress:{anchor:'wrapper1',head:'new1',cursor:'n6',pages:6,gap:false}});
    if(next.state!=='ready')throw Error('next');
    calls=[];
    const completed=await sampleIngestionPages(async path=>{
      calls.push(path);return {status:200,data:[{id:'new7'},{id:'wrapper1'},{id:'older'}],next:'n8'};
    },new Set(),at,next.progress);
    expect(calls).toEqual(['/api/v1/timelines/home?limit=20&max_id=n6']);
    expect(completed).toMatchObject({state:'ready',limited:false,progress:{anchor:'new1',head:null,cursor:null,pages:0,gap:false}});
  });
  test('rejects injected or looping cursors and denied batches',async()=>{
    let calls=0;
    const invalid=await sampleIngestionPages(async()=>{calls++;return {status:200,data:[{id:'one'}],next:'https://evil.org/path'}},new Set(),at);
    expect(calls).toBe(1);expect(invalid).toEqual({state:'unavailable'});
    calls=0;
    expect(await sampleIngestionPages(async()=>({status:200,data:[{id:'id'+ ++calls}],next:'repeat'}),new Set(),at)).toEqual({state:'unavailable'});
    expect(calls).toBe(2);
    calls=0;
    expect(await sampleIngestionPages(async()=>++calls===1?{status:200,data:[{id:'one'}],next:'ok'}:{status:401,data:[]},new Set(),at)).toEqual({state:'unavailable'});
  });
  test('later budget refusal retains exact continuation, missing anchor marks sticky gap',async()=>{
    let calls=0;
    const prior={anchor:'old',head:null,cursor:null,pages:0,gap:false};
    const partial=await sampleIngestionPages(async()=>++calls===1?{status:200,data:[{id:'new'}],next:'resume'}:{status:429,data:[]},new Set(),at,prior);
    expect(partial).toMatchObject({state:'ready',limited:true,progress:{anchor:'old',head:'new',cursor:'resume',pages:1,gap:false}});
    if(partial.state!=='ready')throw Error('partial');
    const end=await sampleIngestionPages(async()=>({status:200,data:[{id:'other'}]}),new Set(),at,partial.progress);
    expect(end).toMatchObject({state:'ready',limited:true,progress:{anchor:'new',gap:true,cursor:null,pages:0}});
  });
  test('bounded scan exhaustion records a gap instead of claiming complete coverage',async()=>{
    const result=await sampleIngestionPages(async()=>({status:200,data:[{id:'new60'}],next:'beyond'}),new Set(),at,{anchor:'old',head:'new1',cursor:'last',pages:59,gap:false});
    expect(result).toMatchObject({state:'ready',limited:true,progress:{anchor:'new1',head:null,cursor:null,pages:0,gap:true}});
  });
  test('coalesces overlapping runs and backs off failures', async () => {
    let now=0, calls=0;
    const sampler = new IngestionSampler(async () => { calls++; return {state:'unavailable'}; }, () => now);
    await Promise.all([sampler.run(),sampler.run()]);
    expect(calls).toBe(1);
    now=60_000; expect(await sampler.run()).toEqual({state:'deferred'});
    now=120_000; await sampler.run(); expect(calls).toBe(2);
    now=300_000; expect(await sampler.run()).toEqual({state:'deferred'});
    now=360_000; await sampler.run(); expect(calls).toBe(3);
  });
});
