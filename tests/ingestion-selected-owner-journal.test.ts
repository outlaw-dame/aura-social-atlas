import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {ownerJournalScope,mintIndexedOwnerJournalReceipt,projectIndexedOwnerJournal} from '../src/lib/ingestion-owner-journal.server';
import {captureIndexedOwnerJournal,completeIndexedOwnerJournal} from '../src/lib/ingestion-owner-journal-runtime.server';
import {indexedIdentity,type IndexedMembershipEvidence} from '../src/lib/ingestion-index-membership.server';
import type {DiscoverySelection} from '../src/lib/ingestion-discovery-selection';
import type {SpotlightModeration} from '../src/lib/spotlight-curation';
import type {IngestionSpotlightResult} from '../src/lib/ingestion-spotlight';
const key=new Uint8Array(32).fill(21),now=1_800_000_000_000,h=(x:string)=>x.repeat(64),uid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const policy:SpotlightModeration={domainCoverage:'complete',blockedHandles:[],mutedHandles:[],blockedIds:[],mutedIds:[],blockedDomains:[]};
const ctx={owner:uid(1),session:uid(2),generation:uid(3),grantHash:h('a'),config:h('b'),policy};
const tag:DiscoverySelection={kind:'tag',tag:'gardening'},other:DiscoverySelection={kind:'tag',tag:'technology'},instance:DiscoverySelection={kind:'instance',host:'example.org'};
const scope=(selection:DiscoverySelection)=>ownerJournalScope(key,{...ctx,mode:'index-selection',selection})!;
const candidate={objectId:'https://example.org/posts/1',actorId:'https://example.org/users/a',handle:'a@example.org',statusId:'native1',observedAt:'2026-12-04T00:00:00Z'};
const member={identity:indexedIdentity(candidate.objectId),continuity:h('c'),candidate};
const evidence:IndexedMembershipEvidence={revision:h('d'),expiresAt:now+100_000,members:[member]};
const native={uri:candidate.objectId,id:candidate.statusId,visibility:'public',account:{id:'author1',uri:candidate.actorId,acct:candidate.handle},tags:[{name:'Gardening'}]};
const ordinary:IngestionSpotlightResult={moderation:true,items:[{item:{id:'story1',source:'Bonfire',title:'Story',description:'Text',url:'https://example.org/article',provider:'example.org',sourceComplete:true,sourceAccounts:[{id:'author1',handle:candidate.handle,actorUrl:candidate.actorId}]},subject:{id:'subject1',statusId:'native1',paragraphs:['Text']}}]};
describe('selected indexed receipt boundaries',()=>{
 test('exact selection scope prevents replay across topic, instance and recent',async()=>{
   const s=scope(tag);expect(s).toMatch(/^[a-f0-9]{64}$/);expect(s).not.toBe(scope(other));expect(s).not.toBe(scope(instance));
   expect(s).not.toBe(ownerJournalScope(key,{...ctx,mode:'index-recent'}));
   expect(ownerJournalScope(key,{...ctx,mode:'index-selection',selection:{kind:'recent'}})).toBeNull();
   expect(ownerJournalScope(key,{...ctx,mode:'index-recent',selection:tag})).toBeNull();
   const token=mintIndexedOwnerJournalReceipt(key,s,evidence.revision,[{identity:member.identity,continuity:member.continuity}],now+90_000,now)!;
   let calls=0;const read=async()=>{calls++;return evidence;};
   for(const wrong of [scope(other),scope(instance),ownerJournalScope(key,{...ctx,mode:'index-recent'})!])expect(await projectIndexedOwnerJournal(key,token,wrong,()=>true,read,()=>now)).toEqual({state:'reset'});
   expect(calls).toBe(0);expect(await projectIndexedOwnerJournal(key,token,s,()=>true,read,()=>now)).toEqual({state:'current',revision:evidence.revision});expect(calls).toBe(1);
 });
 test('same exact relay before/after hydration and removed native tag cannot be signed',async()=>{
   const calls:unknown[]=[];
   const deps={key:()=>key,enabled:()=>true,read:async(_c:string,keys:readonly string[],selector:unknown)=>{calls.push(selector);expect(keys).toEqual([member.identity]);return evidence;},scope:async(_k:Uint8Array,_o:string,_s:unknown,_g:unknown,_c:string,_p:SpotlightModeration,mode?:string,selection?:DiscoverySelection)=>{expect(mode).toBe('index-selection');expect(selection).toEqual(tag);return scope(tag);},now:()=>now};
   const capture=await captureIndexedOwnerJournal(ctx.config,ctx.owner,ctx.session,{access_token:'fixture',cache_generation:ctx.generation},policy,[candidate],()=>true,deps,tag);
   expect(capture?.selection).toEqual(tag);
   expect((await completeIndexedOwnerJournal(capture,ordinary,[native],policy,()=>true,deps)).sync?.scope).toBe(scope(tag));
   expect(await completeIndexedOwnerJournal(capture,ordinary,[{...native,tags:[{name:'gardeningtips'}]}],policy,()=>true,deps)).toBe(ordinary);
   expect(calls).toEqual(Array.from({length:3},()=>({relay:'https://relay.fedi.buzz/tag/gardening'})));
 });
 test('routes require current grant and policy before membership retrieval and exact native match',()=>{
   const s=readFileSync('src/lib/spotlight.functions.ts','utf8'),r=s.slice(s.indexOf('export const getViewerIngestionSpotlight'));
   expect(readFileSync('src/lib/ingestion-feed-intent.ts','utf8')).toContain('selection:discoverySelectionSchema.optional()');expect(r).toContain('approvedDiscoverySelection(selection,config.subscriptions)');
   expect(r.indexOf('await selectIngestionCandidates(')).toBeGreaterThan(r.indexOf('await readDiscoveryOwnerPolicy('));
   expect(r).toContain('hydrated.rows.filter(row=>matchesCurrentDiscoverySelection(row,selection))');
   expect(r).toContain("relay?'index-selection':indexed?'index-recent':'rolling'");
   expect(r).toContain('keys=>readIndexedMembership(configDigest,keys,relay?{relay}:{})');
   expect(r).not.toContain('data.keys');expect(r).not.toContain('data.cursor');
 });
});
