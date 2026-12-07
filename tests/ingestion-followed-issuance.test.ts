import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {captureFollowedOwnerJournal,completeFollowedOwnerJournal} from '../src/lib/ingestion-followed-issuance.server';
import {verifyOwnerJournalReceipt} from '../src/lib/ingestion-owner-journal.server';
import {ingestionConfigDigest} from '../src/lib/ingestion-snapshot.server';
import {indexedIdentity} from '../src/lib/ingestion-index-membership.server';
import {ingestionSpotlightEntries} from '../src/lib/ingestion-spotlight';
import type {DiscoveryOwnerPolicy} from '../src/lib/discovery-owner-policy.server';
const uid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),now=1800000000000,h=(c:string)=>c.repeat(64),key=new Uint8Array(32).fill(7);
const tag={kind:'tag' as const,tag:'gardening'},instance={kind:'instance' as const,host:'example.org'};
const ta='https://relay.fedi.buzz/tag/gardening',ia='https://relay.fedi.buzz/instance/example.org';
const config={owner:uid(9),handle:'ingestion@fedizen.net',subscriptions:new Set([ta,ia])};
const policy:DiscoveryOwnerPolicy['policy']={domainCoverage:'complete',blockedHandles:[],mutedHandles:[],blockedIds:[],mutedIds:[],blockedDomains:[]};
const revision=h('d'),catalog={revision,expiresAt:now+120000,relays:[{actor:ta,nativeId:'tag1'},{actor:ia,nativeId:'instance1'}]};
const candidate=(n:number)=>({objectId:'https://example.org/posts/'+n,actorId:'https://example.org/users/a',handle:'a@example.org',statusId:'p'+n,observedAt:'2026-12-07T00:00:00Z'});
const native=(n:number,tags=['Gardening'])=>{const c=candidate(n);return {id:c.statusId,uri:c.objectId,url:c.objectId,visibility:'public',content:'<p>Garden discussion.</p>',created_at:'2026-12-06T00:00:00Z',account:{id:'author1',acct:c.handle,username:'a',display_name:'A',uri:c.actorId},tags:tags.map(name=>({name})),card:{url:'https://example.net/story'+n,title:'Garden story '+n,description:'A sufficiently detailed preview description for the story.'}};};
const window={members:[1,2,3,4].map(n=>({candidate:candidate(n),sources:n===1?[tag,instance]:[tag]})),knownSources:2,sampledSources:2,limited:true};
const context={config,owner:uid(1),session:uid(2),grant:{access_token:'fixture',cache_generation:uid(3)},revision,expiresAt:now+120000};
describe('followed receipt issuance',()=>{
 test('pre/post exact grouped membership, only three planned identities, no alternate source',async()=>{
   const digest=await ingestionConfigDigest(config),events:string[]=[],evidence={policy,isCurrent:()=>true};
   const deps={key:()=>key,keyCurrent:()=>true,enabled:()=>true,now:()=>now,scope:async()=>h('a'),catalog:async()=>{events.push('catalog');return catalog;},read:async(_c:string,keys:readonly string[],selector?:{relay?:string})=>{events.push(selector!.relay!);return {revision,expiresAt:now+90000,members:[1,2,3,4].map(n=>({identity:indexedIdentity(candidate(n).objectId),continuity:h('e'),candidate:candidate(n)})).filter(m=>keys.includes(m.identity))};}};
   const capture=await captureFollowedOwnerJournal(context,digest,window,evidence,deps);expect(capture).not.toBeNull();
   const rows=[native(1),native(2),native(3)],ordinary={items:ingestionSpotlightEntries(rows),moderation:true as const};
   events.push('hydration');
   const result=await completeFollowedOwnerJournal(capture,ordinary,rows,evidence,deps);
   expect(events).toEqual(['catalog',ia,ta,'hydration',ia,ta,'catalog']);
   const proof=verifyOwnerJournalReceipt(key,result.sync?.receipt,now);expect(proof?.v).toBe(3);
   if(proof?.v!==3)throw Error('missing receipt');expect(proof.sourceSlots).toEqual([0,1,1]);expect(proof.expiresAt).toBe(now+90000);
   expect(proof.identities).toEqual([1,2,3].map(n=>indexedIdentity(candidate(n).objectId)));
   expect(result.items.every(x=>!!x.identityHash)).toBe(true);
 });
 test('changed revision, continuity, native source, catalog mapping and retired key cannot mint affected proof',async()=>{
   const digest=await ingestionConfigDigest(config),evidence={policy,isCurrent:()=>true};
   let mode='none',keyCurrent=true;
   const deps={key:()=>key,keyCurrent:()=>keyCurrent,enabled:()=>true,now:()=>now,scope:async()=>h('a'),catalog:async()=>mode==='mapping'?{...catalog,relays:catalog.relays.map(r=>r.actor===ta?{...r,nativeId:'newid'}:r)}:catalog,read:async(_c:string,keys:readonly string[])=>({revision:mode==='revision'?h('f'):revision,expiresAt:now+90000,members:[{identity:indexedIdentity(candidate(2).objectId),continuity:mode==='continuity'?h('f'):h('e'),candidate:candidate(2)}].filter(m=>keys.includes(m.identity))})};
   const one={...window,members:[window.members[1]]};
   const capture=await captureFollowedOwnerJournal(context,digest,one,evidence,deps);expect(capture).not.toBeNull();
   const rows=[native(2)],ordinary={items:ingestionSpotlightEntries(rows),moderation:true as const};
   for(const m of ['revision','continuity','mapping']){mode=m;expect(await completeFollowedOwnerJournal(capture,ordinary,rows,evidence,deps)).toBe(ordinary);}
   mode='none';expect(await completeFollowedOwnerJournal(capture,ordinary,[native(2,['Other'])],evidence,deps)).toBe(ordinary);
   keyCurrent=false;expect(await completeFollowedOwnerJournal(capture,ordinary,rows,evidence,deps)).toBe(ordinary);
   expect(await captureFollowedOwnerJournal(context,digest,one,evidence,deps)).toBeNull();
 });
});

test('composition verifies live catalog after optional completion and never accepts a second viewer grant',()=>{
  const source=readFileSync('src/lib/ingestion-followed-read.server.ts','utf8');
  const body=source.split('export async function composeFollowedIngestionRead')[1]!.split('export async function readViewerFollowedIngestion')[0]!;
  expect(body.indexOf('const capture=')).toBeLessThan(body.indexOf('const hydrated='));
  expect(body.indexOf('const result=await completeFollowedOwnerJournal')).toBeLessThan(body.lastIndexOf('await verification.stillCurrent()'));
  expect(source).toContain("scope.cachePartition!==JSON.stringify([owner,grant.cache_generation??null])");
  expect(source).toContain('grant:original');
  expect(source).toContain('fedizenGet(original.access_token');
});
