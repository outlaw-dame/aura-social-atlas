import {describe,expect,test} from 'bun:test';
import {composeFollowedIngestionRead,readViewerFollowedIngestion} from '../src/lib/ingestion-followed-read.server';
import type {DiscoveryOwnerPolicy} from '../src/lib/discovery-owner-policy.server';
const cfg='a'.repeat(64),owner='00000000-0000-4000-8000-000000000001',now=1800000000000,tag={kind:'tag' as const,tag:'gardening'},other={kind:'tag' as const,tag:'tech'};
const subs=new Set(['https://relay.fedi.buzz/tag/gardening','https://relay.fedi.buzz/tag/tech']);
const policy:DiscoveryOwnerPolicy['policy']={domainCoverage:'complete',blockedHandles:[],mutedHandles:[],blockedIds:[],mutedIds:[],blockedDomains:[]};
const candidate=(n:number)=>({objectId:'https://example.org/posts/'+n,actorId:'https://example.org/users/a',handle:'a@example.org',statusId:'p'+n,observedAt:'2026-12-06T00:00:00Z'});
describe('verified followed-source read composition',()=>{
 test('confirmed sources only; existing hydration cap and no receipt or native IDs',async()=>{
   const events:string[]=[];
   const verification={sources:[tag,other],limited:false,expiresAt:now+120000,confirm:async()=>{events.push('confirm');return {sources:[tag],limited:true};},stillCurrent:async()=>{events.push('catalog');return true;}};
   const result=await composeFollowedIngestionRead(cfg,subs,owner,verification,{policy,isCurrent:()=>true},async path=>{events.push(path);return {status:404,data:[]};},()=>now,{enabled:()=>true,index:async(_c,s)=>{events.push(s.relay!);return {candidates:Array.from({length:20},(_,i)=>candidate(i)),limited:false,next:null};}});
   expect(events.slice(0,3)).toEqual(['confirm','https://relay.fedi.buzz/tag/gardening','catalog']);
   expect(events.filter(x=>x.startsWith('/api/v1/statuses/'))).toHaveLength(3);expect(events.at(-1)).toBe('catalog');
   expect(result?.knownSources).toBe(2);expect(result?.sampledSources).toBe(1);expect(result?.result.coverageLimited).toBe(true);expect(result?.result.sync).toBeUndefined();
 });
 test('native matching public story keeps filter subject, changed tag or private post does not publish',async()=>{
   const c=candidate(1);
   const native={id:c.statusId,uri:c.objectId,url:c.objectId,visibility:'public',content:'<p>Original garden discussion.</p>',created_at:'2026-12-06T00:00:00Z',
     account:{id:'author1',acct:c.handle,username:'a',display_name:'A',uri:c.actorId},
     tags:[{name:'Gardening'}],media_attachments:[{type:'image',url:'https://example.org/media/1.png',description:'Filter this description'}],
     card:{url:'https://example.net/story',title:'A garden story',description:'A sufficiently detailed preview description for the story.'}};
   const verification={sources:[tag],limited:false,expiresAt:now+120000,confirm:async()=>({sources:[tag],limited:false}),stillCurrent:async()=>true};
   const deps={enabled:()=>true,index:async()=>({candidates:[c],limited:false,next:null})};
   const run=(row:unknown,p=policy)=>composeFollowedIngestionRead(cfg,subs,owner,verification,{policy:p,isCurrent:()=>true},async()=>({status:200,data:[row]}),()=>now,deps);
   const positive=await run(native);expect(positive?.result.items).toHaveLength(1);
   expect(positive?.result.items[0]?.subject).toMatchObject({statusId:'p1',authorId:'author1',visibility:'public',tags:['Gardening'],alt:['Filter this description']});
   expect(positive?.result.sync).toBeUndefined();
   for(const row of [{...native,tags:[{name:'GardeningTips'}]},{...native,visibility:'private'},{...native,id:'other'}])expect((await run(row))?.result.items).toEqual([]);
   expect((await run({...native,card:{...native.card,url:'https://news.example/story'}}))?.result.items).toEqual([]);
   expect((await run(native,{...policy,blockedIds:['author1']}))?.result.items).toEqual([]);
   expect((await run(native,{...policy,blockedDomains:['example.org']}))?.result.items).toEqual([]);
 });
 test('catalog change after hydration, retired policy and expired evidence cannot publish',async()=>{
   let checks=0,reads=0;
   const verification={sources:[tag],limited:false,expiresAt:now+120000,confirm:async()=>({sources:[tag],limited:false}),stillCurrent:async()=>++checks===1};
   const deps={enabled:()=>true,index:async()=>({candidates:[candidate(1)],limited:false,next:null})};
   const read=async()=>{reads++;return {status:404,data:[]};};
   expect(await composeFollowedIngestionRead(cfg,subs,owner,verification,{policy,isCurrent:()=>true},read,()=>now,deps)).toBeNull();expect(reads).toBe(1);expect(checks).toBe(2);
   expect(await composeFollowedIngestionRead(cfg,subs,owner,verification,{policy,isCurrent:()=>false},read,()=>now,deps)).toBeNull();expect(reads).toBe(1);
   expect(await composeFollowedIngestionRead(cfg,subs,owner,{...verification,expiresAt:now},{policy,isCurrent:()=>true},read,()=>now,deps)).toBeNull();expect(reads).toBe(1);
   expect(await readViewerFollowedIngestion(cfg,subs,owner,{access_token:'fixture'} as never,{policy,isCurrent:()=>true})).toBeNull();
 });
});
