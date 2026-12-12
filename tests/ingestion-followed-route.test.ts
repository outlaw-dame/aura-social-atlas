import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {ingestionFeedIntentSchema,ingestionJournalIntentSchema} from '../src/lib/ingestion-feed-intent';
import {ingestionFollowedFeedEnabled} from '../src/lib/ingestion-snapshot.server';
import {sameFollowedCatalog} from '../src/lib/ingestion-followed-authority.server';
import {finalizeFollowedReceipt} from '../src/lib/ingestion-followed-issuance.server';
import {mintFollowedOwnerJournalReceipt} from '../src/lib/ingestion-owner-journal.server';
import type {IngestionSpotlightResult} from '../src/lib/ingestion-spotlight';
const owner='00000000-0000-4000-8000-000000000001';
describe('authenticated followed feed intent',()=>{
 test('strict explicit followed mode is exclusive and cannot nominate source proof',()=>{
   const intent={expectedAtlasUserId:owner};
   expect(ingestionFeedIntentSchema.safeParse(intent).success).toBe(true);
   expect(ingestionFeedIntentSchema.safeParse({...intent,followed:true}).success).toBe(true);
   expect(ingestionFeedIntentSchema.safeParse({...intent,selection:{kind:'tag',tag:'gardening'}}).success).toBe(true);
   for(const bad of [{followed:false},{followed:'true'},{followed:true,selection:{kind:'recent'}},{followed:true,sourceSlots:[0]},{followed:true,scope:'a'},{followed:true,config:'a'},{followed:true,identities:['a']}]) {
     expect(ingestionFeedIntentSchema.safeParse({...intent,...bad}).success).toBe(false);
     expect(ingestionJournalIntentSchema.safeParse({...intent,...bad,receipt:'proof'}).success).toBe(false);
   }
   expect(ingestionJournalIntentSchema.safeParse({...intent,followed:true,receipt:'a'.repeat(1024)}).success).toBe(true);
   expect(ingestionJournalIntentSchema.safeParse({...intent,followed:true,receipt:'a'.repeat(1025)}).success).toBe(false);
 });
 test('every catalog prerequisite and separate feed gate required',()=>{
   const keys=['ATLAS_INGESTION_SNAPSHOT','ATLAS_INGESTION_INDEX','ATLAS_INGESTION_JOURNAL','ATLAS_INGESTION_INDEX_JOURNAL','ATLAS_INGESTION_RELAY_CATALOG','ATLAS_INGESTION_SPOTLIGHT','ATLAS_INGESTION_FOLLOWED_FEED'];
   const prior=keys.map(k=>process.env[k]);
   try{
     for(const k of keys)process.env[k]='verified';
     expect(ingestionFollowedFeedEnabled()).toBe(true);
     for(const k of keys){delete process.env[k];expect(ingestionFollowedFeedEnabled()).toBe(false);process.env[k]='verified';}
   }finally{keys.forEach((k,i)=>{if(prior[i]===undefined)delete process.env[k];else process.env[k]=prior[i];});}
 });
 test('same revision cannot hide missing, added or rebound catalog identity',()=>{
   const a={revision:'a'.repeat(64),expiresAt:1800000000000,relays:[{actor:'https://relay.fedi.buzz/tag/a',nativeId:'a'},{actor:'https://relay.fedi.buzz/tag/b',nativeId:'b'}]};
   expect(sameFollowedCatalog(a,{...a,relays:[...a.relays].reverse()})).toBe(true);
   for(const b of [{...a,relays:a.relays.slice(0,1)},{...a,relays:[a.relays[0],a.relays[0]]},{...a,relays:[a.relays[0],{...a.relays[1],nativeId:'new'}]},{...a,revision:'b'.repeat(64)}])expect(sameFollowedCatalog(a,b)).toBe(false);
 });
 test('existing authenticated routes gate followed intent before native access, use current owner and session only',()=>{
   const s=readFileSync('src/lib/spotlight.functions.ts','utf8');
   const feed=s.split('export const getViewerIngestionSpotlight')[1]!.split('export const getViewerIngestionJournal')[0]!;
   const journal=s.split('export const getViewerIngestionJournal')[1]!;
   for(const route of [feed,journal]){
     expect(route).toContain('.middleware([requireSupabaseAuth])');
     expect(route.indexOf('assertFedizenSessionIntent')).toBeLessThan(route.indexOf('await tokenFor('));
     expect(route.indexOf('ingestionFollowedFeedEnabled()')).toBeLessThan(route.indexOf('await tokenFor('));
     expect(route.indexOf('safeParse(context.claims.session_id)')).toBeLessThan(route.indexOf('await tokenFor('));
     expect(route.indexOf('await readDiscoveryOwnerPolicy')).toBeGreaterThan(route.indexOf('await ownerPersonalRead'));
   }
   expect(feed).toContain('readViewerFollowedIngestion(configDigest,config.subscriptions,context.userId,connected');
   expect(feed).toContain('session:context.claims.session_id');
   expect(journal).toContain('proof.v!==3');
   expect(journal).toContain('redeemViewerFollowedReceipt(data.receipt,context.userId,context.claims.session_id,connected,config,configDigest');
 });
});

test('postflight retirement strips receipt and all identity hashes without altering ordinary content',()=>{
 const key=new Uint8Array(32).fill(7),now=1800000000000,h=(c:string)=>c.repeat(64),scope=h('a'),revision=h('b'),identity=h('c'),expiresAt=now+1000;
 const receipt=mintFollowedOwnerJournalReceipt(key,scope,revision,[{identity,continuity:h('d'),sourceSlot:0}],expiresAt,now)!;
 const item={item:{id:'story',source:'Bonfire' as const,title:'Story',description:'Text',url:'https://example.net/story',provider:'example.net'},subject:{id:'subject',statusId:'p1',paragraphs:['Text']}};
 const result:IngestionSpotlightResult={items:[{...item,identityHash:identity}],moderation:true,sync:{scope,revision,expiresAt,receipt}};
 const ordinary={items:[item],moderation:true};
 expect(finalizeFollowedReceipt(result,key,now)).toBe(result);
 expect(finalizeFollowedReceipt(result,key,expiresAt)).toEqual(ordinary);
 expect(finalizeFollowedReceipt(result,new Uint8Array(32).fill(8),now)).toEqual(ordinary);
 expect(finalizeFollowedReceipt(result,null,now)).toEqual(ordinary);
 expect(finalizeFollowedReceipt({...result,sync:{...result.sync!,revision:h('f')}},key,now)).toEqual(ordinary);
 expect(finalizeFollowedReceipt({...result,items:[{...item,identityHash:h('f')}]},key,now)).toEqual(ordinary);
 expect(finalizeFollowedReceipt({...result,sync:undefined},key,now)).toEqual(ordinary);
});
