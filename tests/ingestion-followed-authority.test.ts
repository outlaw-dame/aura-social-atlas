import {describe,expect,test} from 'bun:test';
import {collectFollowIntentHints,confirmScheduledFollowSources,exactCatalogRelationships,openFollowedSourceVerification} from '../src/lib/ingestion-followed-authority.server';
import {discoverySelectionKey} from '../src/lib/ingestion-discovery-selection';
const prefix='https://relay.fedi.buzz/instance/',now=1800000000000,revision='a'.repeat(64);
const relays=Array.from({length:128},(_,i)=>({actor:prefix+'host'+i+'.example',nativeId:'id'+i}));
const catalog={revision,expiresAt:now+120000,relays},subscriptions=new Set(relays.map(x=>x.actor));
const ids=(path:string)=>new URL('https://fedizen.net'+path).searchParams.getAll('id[]');
const acct=(host:string)=>'instance-'+host+'@relay.fedi.buzz';
describe('bounded catalog-driven current follow verification',()=>{
 test('exact native relationship batch rejects missing, duplicate, unexpected and ambiguous answers',()=>{
   expect(exactCatalogRelationships([{id:'a',following:true},{id:'b',following:true,muting:true}],['a','b'])).toEqual([{id:'a',positive:true},{id:'b',positive:false}]);
   for(const rows of [[{id:'a',following:true}],[{id:'a',following:true},{id:'a',following:false}],[{id:'a',following:true},{id:'c',following:true}],[{id:'a',following:true},{id:'b'}]])expect(exactCatalogRelationships(rows,['a','b'])).toBeNull();
   expect(exactCatalogRelationships([{id:'a',following:true,requested:true}],['a'])).toEqual([{id:'a',positive:false}]);
 });
 test('128 relay IDs use four exact relationship calls and one tag list; no synthetic follow proof',async()=>{
   const paths:string[]=[];
   const hints=await collectFollowIntentHints(catalog,subscriptions,async path=>{paths.push(path);return {status:200,data:path.includes('followed_tags')?[]:ids(path).map(id=>({id,following:true}))};},()=>true,()=>now);
   expect(paths).toHaveLength(5);expect(paths.slice(1).map(p=>ids(p).length)).toEqual([40,40,40,8]);expect(hints?.instances).toHaveLength(128);expect(hints?.sources).toHaveLength(128);
   const lookups:string[]=[];
   const selected=hints!.sources.slice(0,3);
   const verified=await confirmScheduledFollowSources(hints!,selected,async path=>{
     lookups.push(path);
     if(path.includes('/relationships?'))return {status:200,data:ids(path).map(id=>({id,following:true}))};
     const account=new URL('https://fedizen.net'+path).searchParams.get('acct')!;
     const hint=hints!.instances.find(h=>acct(h.selection.host)===account)!;
     return {status:200,data:[{id:hint.identity.nativeId,acct:account,uri:hint.identity.actor}]};
   },()=>true,()=>now);
   expect(verified?.sources).toEqual(selected);expect(lookups).toHaveLength(4);
 });
 test('rebound ID, removed follow and denied request never authorize instance',async()=>{
   const one={...catalog,relays:relays.slice(0,1)},subs=new Set([one.relays[0].actor,'https://relay.fedi.buzz/tag/gardening']);
   const hints=await collectFollowIntentHints(one,subs,async path=>({status:200,data:path.includes('followed_tags')?[{name:'gardening'}]:[{id:'id0',following:true}]}),()=>true,()=>now);
   expect(hints?.sources.map(discoverySelectionKey)).toEqual(['instance:host0.example','tag:gardening']);
   const selected=hints!.sources;
   const wrong=await confirmScheduledFollowSources(hints!,selected,async()=>({status:200,data:[{id:'newid',acct:acct('host0.example'),uri:relays[0].actor}]}),()=>true,()=>now);
   expect(wrong?.sources.map(discoverySelectionKey)).toEqual(['tag:gardening']);expect(wrong?.limited).toBe(true);
   const noFollow=await confirmScheduledFollowSources(hints!,selected,async path=>({status:200,data:path.includes('/relationships?')?[{id:'id0',following:false}]:[{id:'id0',acct:acct('host0.example'),uri:relays[0].actor}]}),()=>true,()=>now);
   expect(noFollow?.sources.map(discoverySelectionKey)).toEqual(['tag:gardening']);
   expect(await confirmScheduledFollowSources(hints!,selected,async()=>({status:403,data:[]}),()=>true,()=>now)).toBeNull();
 });
 test('entire selection is validated before native work and caller mutation cannot change confirmed intent',async()=>{
   const one={...catalog,relays:relays.slice(0,1)},subs=new Set([one.relays[0].actor]);
   const hints=(await collectFollowIntentHints(one,subs,async path=>({status:200,data:path.includes('followed_tags')?[]:[{id:'id0',following:true}]}),()=>true,()=>now))!;
   let calls=0;
   const read=async(path:string)=>{calls++;return {status:200,data:path.includes('/relationships?')?[{id:'id0',following:true}]:[{id:'id0',acct:acct('host0.example'),uri:relays[0].actor}]};};
   expect(await confirmScheduledFollowSources(hints,[hints.sources[0],{kind:'instance',host:'unknown.example'}],read,()=>true,()=>now)).toBeNull();expect(calls).toBe(0);
   const selection=[{kind:'instance' as const,host:'host0.example'}];
   const result=await confirmScheduledFollowSources(hints,selection,async path=>{selection[0].host='other.example';return read(path);},()=>true,()=>now);
   expect(result?.sources).toEqual([{kind:'instance',host:'host0.example'}]);expect(calls).toBe(2);
 });
 test('stale catalog, retired owner and failed chunk stop further egress',async()=>{
   let calls=0,current=true;
   const read=async(path:string)=>{calls++;if(calls===2)current=false;return {status:200,data:ids(path).map(id=>({id,following:true}))};};
   expect(await collectFollowIntentHints(catalog,subscriptions,read,()=>current,()=>now)).toBeNull();expect(calls).toBe(2);
   expect(await collectFollowIntentHints(catalog,subscriptions,read,()=>true,()=>catalog.expiresAt)).toBeNull();expect(calls).toBe(2);
   expect(await openFollowedSourceVerification(revision,subscriptions,{access_token:'fixture'} as never,{policy:{domainCoverage:'complete'} as never,isCurrent:()=>true})).toBeNull();
 });
});
