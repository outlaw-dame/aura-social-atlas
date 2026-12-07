import {describe,expect,test} from 'bun:test';
import {revalidateFollowedSources} from '../src/lib/ingestion-followed-authority.server';
import {redeemFollowedReceipt,redeemViewerFollowedReceipt} from '../src/lib/ingestion-followed-redemption.server';
import {ownerJournalScope,mintFollowedOwnerJournalReceipt} from '../src/lib/ingestion-owner-journal.server';
import {ingestionConfigDigest} from '../src/lib/ingestion-snapshot.server';
import {indexedIdentity} from '../src/lib/ingestion-index-membership.server';
import type {DiscoveryOwnerPolicy} from '../src/lib/discovery-owner-policy.server';
const uid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),now=1800000000000,h=(c:string)=>c.repeat(64),key=new Uint8Array(32).fill(8);
const tag={kind:'tag' as const,tag:'gardening'},instance={kind:'instance' as const,host:'example.org'};
const relay='https://relay.fedi.buzz/',ta=relay+'tag/gardening',ia=relay+'instance/example.org',relays=[{actor:ta,nativeId:'tag1'},{actor:ia,nativeId:'instance1'},...Array.from({length:126},(_,i)=>({actor:relay+'instance/host'+i+'.example',nativeId:'i'+i}))];
const config={owner:uid(9),handle:'ingestion@fedizen.net',subscriptions:new Set(relays.map(x=>x.actor))};
const policy:DiscoveryOwnerPolicy['policy']={domainCoverage:'complete',blockedHandles:[],mutedHandles:[],blockedIds:[],mutedIds:[],blockedDomains:[]};
const catalog={revision:h('d'),expiresAt:now+120000,relays};
const answer=(path:string,following=true)=>path.includes('followed_tags')?{status:200,data:[{name:'Gardening'}]}:path.includes('/lookup?')?{status:200,data:[{id:'instance1',acct:'instance-example.org@relay.fedi.buzz',uri:ia}]}:{status:200,data:[{id:'instance1',following}]};
describe('targeted followed receipt authority',()=>{
 test('128 configured relays but only signed tag and instance reads; no full relationship scan',async()=>{
   const paths:string[]=[];
   const result=await revalidateFollowedSources(catalog,config.subscriptions,[tag,instance],policy,async p=>{paths.push(p);return answer(p);},()=>true,()=>now);
   expect(result).toEqual([tag,instance]);expect(paths).toHaveLength(3);
   expect(paths[0]).toBe('/api/v1/followed_tags?limit=200');expect(paths[1]).toBe('/api/v1/accounts/lookup?acct=instance-example.org%40relay.fedi.buzz');expect(paths[2]).toBe('/api/v1/accounts/relationships?id%5B%5D=instance1');
   paths.length=0;
   expect(await revalidateFollowedSources(catalog,config.subscriptions,[instance],policy,async p=>{paths.push(p);return answer(p,false);},()=>true,()=>now)).toEqual([]);
   expect(paths).toHaveLength(2);expect(paths.every(p=>!p.includes('followed_tags'))).toBe(true);
 });
 test('three signed instances cost exactly three lookups plus one relationship batch',async()=>{
   const selected=[instance,{kind:'instance' as const,host:'host0.example'},{kind:'instance' as const,host:'host1.example'}];
   const paths:string[]=[];
   const result=await revalidateFollowedSources(catalog,config.subscriptions,selected,policy,async path=>{
     paths.push(path);
     const url=new URL('https://fedizen.net'+path);
     if(path.includes('/lookup?')){
       const acct=url.searchParams.get('acct')!,host=acct.slice('instance-'.length,-'@relay.fedi.buzz'.length);
       const r=relays.find(x=>x.actor===relay+'instance/'+host)!;
       return {status:200,data:[{id:r.nativeId,acct,uri:r.actor}]};
     }
     return {status:200,data:url.searchParams.getAll('id[]').map(id=>({id,following:true}))};
   },()=>true,()=>now);
   expect(result).toEqual(selected);expect(paths).toHaveLength(4);expect(paths.filter(x=>x.includes('/relationships?'))).toHaveLength(1);
   expect(new URL('https://fedizen.net'+paths[3]).searchParams.getAll('id[]')).toEqual(['instance1','i0','i1']);
 });
 test('missing or truncated evidence, blocked relay IDs and retired authority fail closed',async()=>{
   let calls=0;const read=async(p:string)=>{calls++;return answer(p);};
   expect(await revalidateFollowedSources(catalog,config.subscriptions,[tag,tag],policy,read,()=>true,()=>now)).toBeNull();
   expect(await revalidateFollowedSources({...catalog,relays:relays.slice(1)},config.subscriptions,[tag],policy,read,()=>true,()=>now)).toBeNull();
   expect(await revalidateFollowedSources(catalog,config.subscriptions,[tag,instance],{...policy,blockedIds:['tag1'],blockedDomains:['example.org']},read,()=>true,()=>now)).toEqual([]);expect(calls).toBe(0);
   expect(await revalidateFollowedSources(catalog,config.subscriptions,[tag],policy,async()=>({status:200,data:[],next:'page'}),()=>true,()=>now)).toBeNull();
   expect(await revalidateFollowedSources(catalog,config.subscriptions,[tag],policy,async()=>({status:200,data:[]}),()=>true,()=>now)).toEqual([]);
   let current=true;expect(await revalidateFollowedSources(catalog,config.subscriptions,[tag,instance],policy,async p=>{current=false;return read(p);},()=>current,()=>now)).toBeNull();expect(calls).toBe(1);
 });
 test('receipt scope verified before native work; exact grouped relay, same revision and final live catalog',async()=>{
   const digest=await ingestionConfigDigest(config),scope=ownerJournalScope(key,{owner:uid(1),session:uid(2),generation:uid(3),grantHash:h('a'),config:digest,policy,mode:'index-followed'})!;
   const sorted=[...config.subscriptions].sort(),candidate={objectId:'https://example.org/posts/1',actorId:'https://example.org/users/a',handle:'a@example.org',statusId:'p1',observedAt:'2026-12-07T00:00:00Z'};
   const member={identity:indexedIdentity(candidate.objectId),continuity:h('e'),candidate};
   const receipt=mintFollowedOwnerJournalReceipt(key,scope,h('c'),[{identity:member.identity,continuity:member.continuity,sourceSlot:sorted.indexOf(ia)}],now+90000,now)!;
   const events:string[]=[];let change:'none'|'revision'|'identity'|'expiry'='none',reads=0;
   const deps={now:()=>now,catalog:async()=>{events.push('catalog');reads++;return reads!==2?catalog:change==='revision'?{...catalog,revision:h('f')}:change==='identity'?{...catalog,relays:catalog.relays.map(x=>x.actor===ia?{...x,nativeId:'rebound'}:x)}:change==='expiry'?{...catalog,expiresAt:now+1000}:catalog;},membership:async(_c:string,keys:readonly string[],selector?:{relay?:string})=>{events.push('membership');expect(keys).toEqual([member.identity]);expect(selector).toEqual({relay:ia});return {revision:catalog.revision,expiresAt:catalog.expiresAt,members:[member]};}};
   const read=async(p:string)=>{events.push(p);return answer(p);};
   expect(await redeemFollowedReceipt(key,receipt,h('b'),config,digest,{policy,isCurrent:()=>true},read,deps)).toEqual({state:'reset'});expect(events).toEqual([]);
   expect((await redeemFollowedReceipt(key,receipt,scope,config,digest,{policy,isCurrent:()=>true},read,deps)).state).toBe('delta');
   expect(events).toEqual(['catalog','/api/v1/accounts/lookup?acct=instance-example.org%40relay.fedi.buzz','/api/v1/accounts/relationships?id%5B%5D=instance1','membership','catalog']);
   for(const mode of ['revision','identity','expiry'] as const){
     events.length=0;reads=0;change=mode;
     expect(await redeemFollowedReceipt(key,receipt,scope,config,digest,{policy,isCurrent:()=>true},read,deps)).toEqual({state:'reset'});
   }
   events.length=0;reads=0;
   expect(await redeemFollowedReceipt(key,receipt,scope,{...config,subscriptions:new Set([ta])},digest,{policy,isCurrent:()=>true},read,deps)).toEqual({state:'reset'});expect(events).toEqual([]);
   expect(await redeemViewerFollowedReceipt(receipt,uid(1),uid(2),{access_token:'fixture'} as never,config,digest,{policy,isCurrent:()=>true})).toEqual({state:'reset'});
 });
});
