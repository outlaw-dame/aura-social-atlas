import {describe,expect,test} from 'bun:test';
import {planFollowedIngestionSources,readFollowedIngestionWindow,matchesFollowedIngestionMember} from '../src/lib/ingestion-followed-window.server';
import {discoverySelectionKey} from '../src/lib/ingestion-discovery-selection';
const actor=(host:string)=>'https://relay.fedi.buzz/instance/'+host;
const tag=(name:string)=>'https://relay.fedi.buzz/tag/'+name;
const account=(host:string,id:string)=>({id,acct:'instance-'+host+'@relay.fedi.buzz',uri:actor(host)});
const cfg='a'.repeat(64),owner='00000000-0000-4000-8000-000000000001',now=1_800_000_000_000;
const candidate=(n:number)=>({objectId:'https://example.org/'+n,actorId:'https://example.org/users/a',handle:'a@example.org',statusId:'p'+n,observedAt:'2026-12-06T00:00:00Z'});
const evidence=(tags:unknown,relayAccounts:unknown=[],relationships:unknown=[])=>({tags,tagsComplete:true,relayAccounts,relationships,relationsComplete:true});
describe('bounded followed ingestion window',()=>{
 test('only configured current native follows, never pending, ambiguous or lookalike relay',()=>{
   const approved=new Set([tag('gardening'),actor('example.org'),actor('other.example'),actor('third.example')]);
   const result=planFollowedIngestionSources(approved,evidence([{name:'#Gardening'},{name:'gardening'},{name:'unknown'}],[account('example.org','1'),account('other.example','2'),{...account('third.example','3'),uri:actor('wrong.example')}],[{id:'1',following:true},{id:'2',following:false,requested:true},{id:'3',following:true}]));
   expect(result.sources.map(discoverySelectionKey)).toEqual(['instance:example.org','tag:gardening']);expect(result.limited).toBe(true);
   expect(planFollowedIngestionSources(approved,evidence([], [account('example.org','1'),account('example.org','2')],[{id:'1',following:true},{id:'2',following:false}])).sources).toEqual([]);
   expect(planFollowedIngestionSources(approved,evidence([], [account('example.org','1')],[{id:'1',following:true},{id:'1',following:false}])).sources).toEqual([]);
 });
 test('malformed duplicate IDs and contradictory or blocked relationships cannot admit an instance',()=>{
   const approved=new Set([actor('example.org'),actor('other.example')]);
   for(const rows of [[account('example.org','1'),{id:'1',acct:'unrelated@example.org'}],[account('example.org','1'),{...account('example.org','2'),uri:actor('wrong.example')}],[account('example.org','1'),account('other.example','1'),account('other.example','2')]]){
     expect(planFollowedIngestionSources(approved,evidence([],rows,[{id:'1',following:true},{id:'2',following:true}])).sources).toEqual([]);
   }
   for(const relations of [[{id:'1',following:true},{id:'1'}],[{id:'1',following:true,requested:true}],[{id:'1',following:true,blocking:true}],[{id:'1',following:true,muting:true}],[{id:'1',following:true,domain_blocking:true}]])expect(planFollowedIngestionSources(approved,evidence([],[account('example.org','1')],relations)).sources).toEqual([]);
 });
 test('all configured sources rotate fairly; at most three 20-row indexed pages per slot',async()=>{
   const names=Array.from({length:128},(_,i)=>'tag'+i),approved=new Set(names.map(tag));
   const plan=planFollowedIngestionSources(approved,evidence(names.map(name=>({name}))));
   expect(plan.sources).toHaveLength(128);const seen=new Set<string>();let calls=0;
   const deps={enabled:()=>true,index:async(_c:string,s:{relay?:string;limit?:number})=>{calls++;expect(s.limit).toBe(20);seen.add(s.relay!);return {candidates:[],limited:false,next:null};}};
   for(let i=0;i<43;i++){const result=await readFollowedIngestionWindow(cfg,approved,plan,owner,now+i*120_000,()=>true,deps);expect(result?.sampledSources).toBe(3);}
   expect(calls).toBe(129);expect(seen.size).toBe(128);
 });
 test('repeated source visits rotate through every candidate head without stride aliasing',async()=>{
   const names=Array.from({length:6},(_,i)=>'tag'+i),approved=new Set(names.map(tag)),plan=planFollowedIngestionSources(approved,evidence(names.map(name=>({name}))));
   const seen=new Map(names.map(name=>[name,new Set<string>()]));
   const deps={enabled:()=>true,index:async(_c:string,s:{relay?:string})=>({candidates:Array.from({length:20},(_,i)=>candidate(100*names.indexOf(s.relay!.split('/').pop()!)+i)),limited:false,next:null})};
   for(let i=0;i<40;i++){
     const w=await readFollowedIngestionWindow(cfg,approved,plan,owner,now+i*120_000,()=>true,deps);
     expect(w?.members).toHaveLength(60);
     for(const m of w!.members.slice(0,3)){const s=m.sources[0];if(s.kind==='tag')seen.get(s.tag)!.add(m.candidate.statusId);}
   }
   for(const ids of seen.values())expect(ids.size).toBe(20);
 });
 test('round-robin unique candidates, cross-source conflict withheld and exact native membership',async()=>{
   const approved=new Set([tag('gardening'),tag('tech'),actor('example.org')]);
   const plan=planFollowedIngestionSources(approved,evidence([{name:'gardening'},{name:'tech'}],[account('example.org','1')],[{id:'1',following:true}]));
   const result=await readFollowedIngestionWindow(cfg,approved,plan,owner,now,()=>true,{enabled:()=>true,index:async(_c,s)=>{
     const candidates=s.relay===tag('gardening')?[candidate(1),candidate(2),candidate(7)]:s.relay===tag('tech')?[candidate(3),candidate(4),{...candidate(7),statusId:'conflict'}]:[candidate(5),candidate(6),candidate(1)];
     return {candidates,limited:false,next:null};
   }});
   expect(result?.members).toHaveLength(6);expect(result?.limited).toBe(true);
   const member=result!.members.find(m=>m.candidate.objectId===candidate(2).objectId)!;
   expect(matchesFollowedIngestionMember({uri:candidate(2).objectId,id:'p2',tags:[{name:'Gardening'}]},member)).toBe(true);
   expect(matchesFollowedIngestionMember({uri:candidate(2).objectId,id:'p2',tags:[{name:'tech'}]},member)).toBe(false);
   expect(matchesFollowedIngestionMember({uri:candidate(2).objectId,id:'other',tags:[{name:'Gardening'}]},member)).toBe(false);
   expect(result!.members.find(m=>m.candidate.objectId===candidate(1).objectId)?.sources).toHaveLength(2);
   expect(new Set(result!.members.slice(0,3).flatMap(m=>m.sources.map(discoverySelectionKey))).size).toBe(3);
 });
 test('confirmation is subtractive, before index reads, and does not rotate or refill rejected sources',async()=>{
   const names=Array.from({length:6},(_,i)=>'tag'+i),approved=new Set(names.map(tag)),plan=planFollowedIngestionSources(approved,evidence(names.map(name=>({name}))));
   const baseline:string[]=[],reads:string[]=[],events:string[]=[];
   const page={candidates:[],limited:false,next:null};
   await readFollowedIngestionWindow(cfg,approved,plan,owner,now,()=>true,{enabled:()=>true,index:async(_c,s)=>{baseline.push(s.relay!);return page;}});
   const result=await readFollowedIngestionWindow(cfg,approved,plan,owner,now,()=>true,{enabled:()=>true,confirm:async scheduled=>{events.push('confirm');expect(scheduled).toHaveLength(3);return {sources:scheduled.slice(1),limited:true};},index:async(_c,s)=>{events.push('index');reads.push(s.relay!);return page;}});
   expect(reads).toEqual(baseline.slice(1));expect(events).toEqual(['confirm','index','index']);expect(result?.sampledSources).toBe(2);expect(result?.knownSources).toBe(6);expect(result?.limited).toBe(true);
   for(const confirm of [async()=>null,async()=>({sources:[{kind:'tag' as const,tag:'unknown'}],limited:false}),async(scheduled:readonly typeof plan.sources[number][])=>({sources:[scheduled[0],scheduled[0]],limited:false})]){
     expect(await readFollowedIngestionWindow(cfg,approved,plan,owner,now,()=>true,{enabled:()=>true,confirm,index:async()=>{throw Error('unexpected index read');}})).toBeNull();
   }
   expect(reads).toHaveLength(2);
 });
 test('no fallback or extra index read when authority, flag, source or page fails',async()=>{
   const approved=new Set([tag('gardening')]),plan=planFollowedIngestionSources(approved,evidence([{name:'gardening'}]));
   let current=true,calls=0;
   const deps={enabled:()=>true,index:async()=>{calls++;current=false;return {candidates:[candidate(1)],limited:false,next:null};}};
   expect(await readFollowedIngestionWindow(cfg,approved,plan,owner,now,()=>current,deps)).toBeNull();
   expect(await readFollowedIngestionWindow(cfg,new Set(),plan,owner,now,()=>true,deps)).toBeNull();expect(calls).toBe(1);
   expect(await readFollowedIngestionWindow(cfg,approved,plan,owner,now,()=>true,{enabled:()=>true,index:async()=>null})).toBeNull();
 });
});
