import {describe,expect,test} from 'bun:test';
import {revalidateFollowedSources} from '../src/lib/ingestion-followed-authority.server';
import {redeemFollowedReceipt,redeemViewerFollowedReceipt,redeemFollowedReceipts,inspectFollowedReceipts,prepareFollowedReceiptBatch} from '../src/lib/ingestion-followed-redemption.server';
import {ownerJournalScope,mintFollowedOwnerJournalReceipt,verifyOwnerJournalReceipt} from '../src/lib/ingestion-owner-journal.server';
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

test('two receipts share one native source confirmation and retain separate expiry and continuity',async()=>{
  const digest=await ingestionConfigDigest(config),scope=ownerJournalScope(key,{owner:uid(1),session:uid(2),generation:uid(3),grantHash:h('a'),config:digest,policy,mode:'index-followed'})!;
  const slot=[...config.subscriptions].sort().indexOf(ia);
  const member=(n:number)=>{const candidate={objectId:'https://example.org/posts/'+n,actorId:'https://example.org/users/a',handle:'a@example.org',statusId:'p'+n,observedAt:'2026-12-07T00:00:00Z'};return {identity:indexedIdentity(candidate.objectId),continuity:h('e'),candidate};};
  const members=[member(1),member(2),member(3)];
  const seal=(rows:typeof members,expiry:number,revision=h('c'),s=scope)=>mintFollowedOwnerJournalReceipt(key,s,revision,rows.map(x=>({identity:x.identity,continuity:x.continuity,sourceSlot:slot})),expiry,now)!;
  const receipts=[seal(members.slice(0,2),now+45000),seal(members.slice(2),now+90000)];
  const events:string[]=[];let catalogReads=0,change=false;
  const deps={now:()=>now,catalog:async()=>{events.push('catalog');catalogReads++;return change&&catalogReads===2?{...catalog,revision:h('f')}:catalog;},membership:async(_c:string,keys:readonly string[],selector?:{relay?:string})=>{events.push('membership');expect(selector).toEqual({relay:ia});return {revision:catalog.revision,expiresAt:catalog.expiresAt,members:members.filter(x=>keys.includes(x.identity)&&x!==members[0])};}};
  const read=async(path:string)=>{events.push(path);return answer(path);};
  const evidence={policy,isCurrent:()=>true};
  const result=await redeemFollowedReceipts(key,receipts,scope,config,digest,evidence,read,deps);
  expect(result.state).toBe('batch');
  if(result.state!=='batch')throw Error('expected batch');
  expect(result.revision).toBe(catalog.revision);expect(result.windows).toHaveLength(2);
  const [first,second]=result.windows;
  if(first?.state!=='delta'||second?.state!=='delta')throw Error('expected projections');
  expect(first.withdraw).toEqual([members[0]!.identity]);expect(second.withdraw).toEqual([]);
  expect(verifyOwnerJournalReceipt(key,first.receipt,now)?.expiresAt).toBe(now+45000);
  expect(verifyOwnerJournalReceipt(key,second.receipt,now)?.expiresAt).toBe(now+90000);
  expect(events).toEqual(['catalog','/api/v1/accounts/lookup?acct=instance-example.org%40relay.fedi.buzz','/api/v1/accounts/relationships?id%5B%5D=instance1','membership','membership','catalog']);
  events.length=0;catalogReads=0;
  for(const bad of [[receipts[0]!,receipts[0]!],[receipts[0]!,seal(members.slice(1),now+90000)],[receipts[0]!,seal(members.slice(2),now+90000,h('b'))],[receipts[0]!,seal(members.slice(2),now+90000,h('c'),h('b'))],[...receipts,'forged']]){
    expect(await redeemFollowedReceipts(key,bad,scope,config,digest,evidence,read,deps)).toEqual({state:'reset'});
  }
  expect(events).toEqual([]);expect(inspectFollowedReceipts(key,receipts,now+45000)).toBeNull();
  change=true;expect(await redeemFollowedReceipts(key,receipts,scope,config,digest,evidence,read,deps)).toEqual({state:'reset'});
});
test('batch rejects source union beyond original three-source provider bound before dispatch',async()=>{
  const digest=await ingestionConfigDigest(config),scope=ownerJournalScope(key,{owner:uid(1),session:uid(2),generation:uid(3),grantHash:h('a'),config:digest,policy,mode:'index-followed'})!;
  const seal=(slots:number[],ids:string[])=>mintFollowedOwnerJournalReceipt(key,scope,h('c'),slots.map((sourceSlot,i)=>({sourceSlot,identity:h(ids[i]!),continuity:h('e')})),now+90000,now)!;
  const receipts=[seal([0,1],['a','b']),seal([2,3],['c','d'])];
  expect(inspectFollowedReceipts(key,receipts,now)).toBeNull();
});

test('prepared withdrawal shares exactly the confirmed source subset with one append plan',async()=>{
  const digest=await ingestionConfigDigest(config),scope=ownerJournalScope(key,{owner:uid(1),session:uid(2),generation:uid(3),grantHash:h('a'),config:digest,policy,mode:'index-followed'})!;
  const candidate={objectId:'https://example.org/posts/1',actorId:'https://example.org/users/a',handle:'a@example.org',statusId:'p1',observedAt:'2026-12-07T00:00:00Z'};
  const member={identity:indexedIdentity(candidate.objectId),continuity:h('e'),candidate};
  const receipt=mintFollowedOwnerJournalReceipt(key,scope,h('c'),[{identity:member.identity,continuity:member.continuity,sourceSlot:[...config.subscriptions].sort().indexOf(ia)}],now+90000,now)!;
  let calls=0,current=true;
  const deps={now:()=>now,catalog:async()=>catalog,membership:async()=>({revision:catalog.revision,expiresAt:catalog.expiresAt,members:[member]})};
  const prepared=await prepareFollowedReceiptBatch(key,[receipt],scope,config,digest,{policy,isCurrent:()=>current},async path=>{calls++;return answer(path);},deps);
  expect(prepared?.result.windows[0]?.state).toBe('delta');expect(prepared?.excluded).toEqual([member.identity]);
  expect(await prepared?.verification.confirm([tag])).toBeNull();
  expect(await prepared?.verification.confirm([instance])).toEqual({sources:[instance],limited:true});
  expect(await prepared?.verification.confirm([instance])).toBeNull();expect(calls).toBe(2);
  current=false;expect(await prepared?.stillCurrent()).toBe(false);
});

test('append preparation on same revision skips native and membership work',async()=>{
  const digest=await ingestionConfigDigest(config),scope=ownerJournalScope(key,{owner:uid(1),session:uid(2),generation:uid(3),grantHash:h('a'),config:digest,policy,mode:'index-followed'})!;
  const receipt=mintFollowedOwnerJournalReceipt(key,scope,catalog.revision,[{identity:h('1'),continuity:h('2'),sourceSlot:[...config.subscriptions].sort().indexOf(ia)}],now+90000,now)!;
  let calls=0,membership=0;
  const result=await prepareFollowedReceiptBatch(key,[receipt],scope,config,digest,{policy,isCurrent:()=>true},async path=>{calls++;return answer(path);},{now:()=>now,catalog:async()=>catalog,membership:async()=>{membership++;return null;}},true);
  expect(result).toBeNull();expect(calls).toBe(0);expect(membership).toBe(0);
});
