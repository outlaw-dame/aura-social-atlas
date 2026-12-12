import {describe,expect,test} from 'bun:test';
import {openFollowedIncrement,finalizeIncrementPage,readViewerFollowedIncrement} from '../src/lib/ingestion-followed-increment.server';
import {excludePriorFollowedMembers} from '../src/lib/ingestion-followed-window.server';
import {ownerJournalScope,mintFollowedOwnerJournalReceipt,verifyOwnerJournalReceipt} from '../src/lib/ingestion-owner-journal.server';
import {ingestionConfigDigest} from '../src/lib/ingestion-snapshot.server';
import {indexedIdentity} from '../src/lib/ingestion-index-membership.server';
import {ingestionFeedIntentSchema,ingestionJournalIntentSchema} from '../src/lib/ingestion-feed-intent';
import type {DiscoveryOwnerPolicy} from '../src/lib/discovery-owner-policy.server';
const uid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),now=1800000000000,h=(c:string)=>c.repeat(64),key=new Uint8Array(32).fill(8);
const tag={kind:'tag' as const,tag:'gardening'},instance={kind:'instance' as const,host:'example.org'};
const relay='https://relay.fedi.buzz/',ta=relay+'tag/gardening',ia=relay+'instance/example.org',relays=[{actor:ta,nativeId:'tag1'},{actor:ia,nativeId:'instance1'},...Array.from({length:126},(_,i)=>({actor:relay+'instance/host'+i+'.example',nativeId:'i'+i}))];
const config={owner:uid(9),handle:'ingestion@fedizen.net',subscriptions:new Set(relays.map(x=>x.actor))};
const policy:DiscoveryOwnerPolicy['policy']={domainCoverage:'complete',blockedHandles:[],mutedHandles:[],blockedIds:[],mutedIds:[],blockedDomains:[]};
const evidence={policy,isCurrent:()=>true},catalog={revision:h('d'),expiresAt:now+120000,relays};
const candidate=(id:string)=>({objectId:'https://example.org/posts/'+id,actorId:'https://example.org/users/a',handle:'a@example.org',statusId:id,observedAt:'2026-12-07T00:00:00Z'});
const old=indexedIdentity(candidate('old').objectId);
async function fixture(){
  const digest=await ingestionConfigDigest(config),scope=ownerJournalScope(key,{owner:uid(1),session:uid(2),generation:uid(3),grantHash:h('a'),config:digest,policy,mode:'index-followed'})!;
  const sorted=[...config.subscriptions].sort();
  const receipt=mintFollowedOwnerJournalReceipt(key,scope,h('c'),[{identity:old,continuity:h('e'),sourceSlot:sorted.indexOf(ia)},{identity:h('b'),continuity:h('f'),sourceSlot:sorted.indexOf(ta)}],now+90000,now)!;
  return {digest,scope,receipt};
}
describe('new-only followed retrieval',()=>{
 test('request schema accepts only explicit followed plus opaque receipt',()=>{
   expect(ingestionFeedIntentSchema.safeParse({expectedAtlasUserId:uid(1),followed:true,incrementalReceipt:'proof'}).success).toBe(true);
   for(const v of [{incrementalReceipt:'proof'},{followed:true,selection:tag,incrementalReceipt:'proof'},{followed:true,incrementalReceipt:'proof',identities:[old]},{followed:true,incrementalReceipt:'x'.repeat(1025)}])
     expect(ingestionFeedIntentSchema.safeParse({expectedAtlasUserId:uid(1),...v}).success).toBe(false);
   expect(ingestionJournalIntentSchema.safeParse({expectedAtlasUserId:uid(1),followed:true,receipt:'proof',incrementalReceipt:'proof'}).success).toBe(false);
 });
 test('only signed source slots, no full relationship scan, single-use current confirmation',async()=>{
   const {digest,scope,receipt}=await fixture(),paths:string[]=[];
   const read=async(path:string)=>{paths.push(path);return path.includes('followed_tags')?{status:200,data:[{name:'Gardening'}]}:path.includes('/lookup?')?{status:200,data:[{id:'instance1',acct:'instance-example.org@relay.fedi.buzz',uri:ia}]}:{status:200,data:[{id:'instance1',following:true}]};};
   const deps={now:()=>now,catalog:async()=>catalog};
   const plan=await openFollowedIncrement(key,receipt,scope,config,digest,evidence,read,deps);
   expect(plan?.excluded).toEqual([old,h('b')]);expect(paths).toEqual([]);
   expect(await plan?.verification.confirm([tag,instance])).toEqual({sources:[tag,instance],limited:true});
   expect(paths).toEqual(['/api/v1/followed_tags?limit=200','/api/v1/accounts/lookup?acct=instance-example.org%40relay.fedi.buzz','/api/v1/accounts/relationships?id%5B%5D=instance1']);
   expect(await plan?.verification.confirm([tag])).toBeNull();expect(paths).toHaveLength(3);
 });
 test('wrong scope, retired receipt, same revision and changed config stop before provider work',async()=>{
   const {digest,scope,receipt}=await fixture();let native=0,db=0;
   const read=async()=>{native++;return {status:200,data:[]};},deps={now:()=>now,catalog:async()=>{db++;return catalog;}};
   expect(await openFollowedIncrement(key,receipt,h('0'),config,digest,evidence,read,deps)).toBeNull();
   expect(await openFollowedIncrement(key,receipt,scope,config,digest,evidence,read,{...deps,now:()=>now+90000})).toBeNull();
   expect(await openFollowedIncrement(key,receipt,scope,{...config,subscriptions:new Set([ta])},digest,evidence,read,deps)).toBeNull();
   expect(db).toBe(0);
   expect(await openFollowedIncrement(key,receipt,scope,config,digest,evidence,read,{...deps,catalog:async()=>({...catalog,revision:h('c')})})).toBeNull();
   expect(native).toBe(0);
   expect(await readViewerFollowedIncrement({key,receipt,proof:{v:3,scope,revision:h('c'),identities:[old],continuities:[h('e')],sourceSlots:[0],expiresAt:now+90000}},digest,config,uid(1),uid(2),{access_token:'fixture'} as never,evidence)).toBeNull();
 });
 test('same revision catalog mapping change and unfollow cannot authorize candidates',async()=>{
   const {digest,scope,receipt}=await fixture();let db=0,native=0;
   const deps={now:()=>now,catalog:async()=>++db===1?catalog:{...catalog,relays:catalog.relays.map(x=>x.actor===ia?{...x,nativeId:'rebound'}:x)}};
   const p=await openFollowedIncrement(key,receipt,scope,config,digest,evidence,async()=>{native++;return {status:200,data:[]};},deps);
   expect(await p?.verification.confirm([tag,instance])).toBeNull();expect(native).toBe(0);
   const q=await openFollowedIncrement(key,receipt,scope,config,digest,evidence,async path=>path.includes('followed_tags')?{status:200,data:[]}:path.includes('/lookup?')?{status:200,data:[{id:'instance1',acct:'instance-example.org@relay.fedi.buzz',uri:ia}]}:{status:200,data:[{id:'instance1',following:false}]},{now:()=>now,catalog:async()=>catalog});
   expect(await q?.verification.confirm([tag,instance])).toEqual({sources:[],limited:true});
 });
 test('exclude signed old identities before hydration, preserve fair remaining order and reject invalid exclusions',()=>{
   const window={members:[{candidate:candidate('new1'),sources:[tag]},{candidate:candidate('old'),sources:[instance]},{candidate:candidate('new2'),sources:[instance]}],knownSources:2,sampledSources:2,limited:true};
   expect(excludePriorFollowedMembers(window,[old])?.members.map(x=>x.candidate.statusId)).toEqual(['new1','new2']);
   expect(window.members).toHaveLength(3);
   expect(excludePriorFollowedMembers(window,[old,old])).toBeNull();
   expect(excludePriorFollowedMembers(window,['invalid'])).toBeNull();
 });
 test('incremental publication requires exact new proof, signed slots and no old identities',async()=>{
   const {scope,receipt}=await fixture(),proof=verifyOwnerJournalReceipt(key,receipt,now);
   if(!proof||proof.v!==3)throw Error('invalid fixture');
   const prior={key,receipt,proof},slot=proof.sourceSlots[0]!,newId=h('d');
   const entry={item:{id:'one',source:'Bonfire',title:'One',description:'One',url:'https://example.org/one',provider:'example.org'},subject:{id:'one',paragraphs:['one']}} as const;
   const sync=(identity:string,revision=h('f'),sourceSlot=slot,scopeValue=scope)=>({scope:scopeValue,revision,expiresAt:now+1000,receipt:mintFollowedOwnerJournalReceipt(key,scopeValue,revision,[{identity,continuity:h('e'),sourceSlot}],now+1000,now)!});
   const result={moderation:true as const,items:[{...entry,identityHash:newId},{...entry,item:{...entry.item,id:'two'}}],sync:sync(newId)};
   expect(finalizeIncrementPage(result as never,prior,now).items).toHaveLength(1);
   for(const value of [{...result,sync:undefined},{...result,sourceUnavailable:true},{...result,sync:sync(newId,proof.revision)},{...result,sync:sync(newId,h('f'),(slot+1)%128)},{...result,sync:sync(newId,h('f'),slot,h('0'))},{...result,sync:sync(old),items:[{...entry,identityHash:old}]},{...result,items:[{...entry,identityHash:h('a')}]}])
      expect(finalizeIncrementPage(value as never,prior,now).moderation).toBeNull();
   expect(finalizeIncrementPage(result as never,prior,proof.expiresAt).items).toEqual([]);
 });
});
