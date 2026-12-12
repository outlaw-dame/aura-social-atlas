import {describe,expect,test} from 'bun:test';
import {QueryClient,QueryObserver} from '@tanstack/react-query';
import {readFileSync} from 'node:fs';
import {canonicalSpotlightSource,spotlightSourceIntent,spotlightSourceKey,followedReadDeadline} from '../src/lib/spotlight-source';
import {selectedDiscoveryQueryKey,registerSelectedDiscovery,receiveSelectedDiscovery} from '../src/components/social/selected-discovery-reconciliation';
import {createIngestionReconciler} from '../src/components/social/ingestion-reconciliation';
import type {IngestionSpotlightResult} from '../src/lib/ingestion-spotlight';
const owner='00000000-0000-4000-8000-000000000001',hub='00000000-0000-4000-8000-000000000002',now=100000,h=(c:string)=>c.repeat(64);
const followed={kind:'followed'} as const,tag={kind:'tag',tag:'followed'} as const;
const followKey=selectedDiscoveryQueryKey(owner,followed,1),tagKey=selectedDiscoveryQueryKey(owner,tag,1),recent=['spotlight-viewer',owner,'ingestion'];
const data:IngestionSpotlightResult={moderation:true,items:[{item:{id:'one',source:'Bonfire',title:'One',description:'One',url:'https://example.org/one',provider:'example.org'},subject:{id:'one',paragraphs:['one']},identityHash:h('c')}],sync:{scope:h('a'),revision:h('b'),expiresAt:now+100000,receipt:'proof.'+h('e')}};
describe('followed browser mode',()=>{
 test('explicit independent gate, strict canonical intent, no selection collision',()=>{
   expect(canonicalSpotlightSource(followed,false,true)).toEqual(followed);
   expect(canonicalSpotlightSource(followed,true,false)).toBeNull();
   expect(canonicalSpotlightSource({...followed,sourceSlots:[1]},true,true)).toBeNull();
   expect(canonicalSpotlightSource(tag,false,true)).toBeNull();
   expect(spotlightSourceIntent(followed)).toEqual({followed:true});
   expect(spotlightSourceIntent(tag)).toEqual({selection:tag});
   expect(spotlightSourceKey(followed)).not.toBe(spotlightSourceKey(tag));
   expect(followKey).not.toEqual(tagKey);expect(followKey).not.toEqual(selectedDiscoveryQueryKey(owner,followed,2));
   expect(followKey).not.toEqual(selectedDiscoveryQueryKey('another',followed,1));
 });
 test('single live registration, followed withdrawal cannot affect recent or tag query',async()=>{
   const qc=new QueryClient();
   for(const key of [followKey,tagKey,recent])qc.setQueryData(key,data,{updatedAt:now-1000});
   const observer=new QueryObserver(qc,{queryKey:followKey,queryFn:async()=>data,staleTime:Infinity}),unsubscribe=observer.subscribe(()=>{});
   let reads=0,retired=0;
   const old=registerSelectedDiscovery(qc,owner,()=>true,{receive:async()=>{throw Error('retired source');},stop:()=>{retired++;}});
   const controller=createIngestionReconciler(qc,owner,()=>now,{queryKey:followKey,checkpointSlot:'selected',memoryOnly:true,current:()=>true,read:async receipt=>{reads++;expect(receipt).toBe(data.sync!.receipt);return {state:'delta',previous:h('b'),revision:h('f'),withdraw:[h('c')],needsRead:true,receipt:'next.'+h('e')};}});
   let pending:Promise<void>|undefined;
   const stop=registerSelectedDiscovery(qc,owner,()=>true,{receive:(revision,position)=>pending=controller.receive(revision,position),stop:controller.stop});
   try{old();expect(retired).toBe(2);expect(receiveSelectedDiscovery(qc,owner,h('f'),{hub,offset:'batch2'})).toBe(true);await pending;
     expect(reads).toBe(1);expect(qc.getQueryData<IngestionSpotlightResult>(followKey)?.items).toEqual([]);
     expect(qc.getQueryData(tagKey)).toBe(data);expect(qc.getQueryData(recent)).toBe(data);expect(qc.getQueryState(followKey)?.dataUpdatedAt).toBe(now-1000);
   }finally{stop();unsubscribe();qc.clear();}
 });
 test('shared source control and existing checkpoint slot, no extra stream',()=>{
   const hook=readFileSync('src/components/social/useCuratedSpotlight.ts','utf8'),control=readFileSync('src/components/social/SpotlightSourceControl.tsx','utf8');
   expect(control).toContain('VITE_ATLAS_INGESTION_FOLLOWED_FEED');
   expect(control).toContain('Followed sources');
   expect(hook).toContain('...spotlightSourceIntent(selection)');
   expect(hook).toContain("checkpointSlot:'selected'");
   expect(hook).toContain("captureFullDiscoveryRead(qc,identity,signal,undefined,'selected',selectedKey)");
   expect(hook).toContain('if(selected)return selectModeratedSpotlight([],ingestionItems,policy)');
 });
});

test('followed display deadline never extends on journal delta or malformed proof',()=>{
  expect(followedReadDeadline(data,now-1000,now)).toBe(now+100000);
  expect(followedReadDeadline({...data,sync:undefined},now-1000,now)).toBe(now+119000);
  expect(followedReadDeadline({...data,sync:{...data.sync!,expiresAt:now}},now-1000,now)).toBe(0);
  expect(followedReadDeadline(data,now+1,now)).toBe(0);
  expect(followedReadDeadline({...data,moderation:null},now-1000,now)).toBe(0);
});
test('changed followed hint without usable receipt withdraws exact view without early refetch',async()=>{
  const qc=new QueryClient(),unproven={...data,sync:undefined};qc.setQueryData(followKey,unproven,{updatedAt:now-1000});qc.setQueryData(tagKey,data);
  let nativeReads=0,fullReads=0;
  const observer=new QueryObserver(qc,{queryKey:followKey,queryFn:async()=>{fullReads++;return data;},staleTime:Infinity}),unsubscribe=observer.subscribe(()=>{});
  const r=createIngestionReconciler(qc,owner,()=>now,{queryKey:followKey,checkpointSlot:'selected',memoryOnly:true,withdrawUnproven:true,current:()=>true,read:async()=>{nativeReads++;return {state:'reset'};}});
  try{await r.receive(h('f'),{hub,offset:'batch2'});expect(qc.getQueryData<IngestionSpotlightResult>(followKey)?.items).toEqual([]);expect(qc.getQueryData(tagKey)).toBe(data);
    expect(qc.getQueryState(followKey)?.dataUpdatedAt).toBe(now-1000);expect(nativeReads).toBe(0);expect(fullReads).toBe(0);
  }finally{r.stop();unsubscribe();qc.clear();}
});
test('newer hint during pending followed redemption cannot leave stale content or allow late publication',async()=>{
  const qc=new QueryClient();qc.setQueryData(followKey,data,{updatedAt:now-1000});
  const observer=new QueryObserver(qc,{queryKey:followKey,queryFn:async()=>data,staleTime:Infinity}),unsubscribe=observer.subscribe(()=>{});
  let release!:(v:unknown)=>void,reads=0;
  const r=createIngestionReconciler(qc,owner,()=>now,{queryKey:followKey,checkpointSlot:'selected',memoryOnly:true,withdrawUnproven:true,current:()=>true,read:()=>{reads++;return new Promise(resolve=>{release=resolve;});}});
  try{
    const pending=r.receive(h('f'),{hub,offset:'batch2'});
    await r.receive(h('d'),{hub,offset:'batch3'});
    expect(qc.getQueryData<IngestionSpotlightResult>(followKey)?.items).toEqual([]);
    release({state:'current',revision:h('b')});await pending;
    expect(qc.getQueryData<IngestionSpotlightResult>(followKey)?.items).toEqual([]);expect(reads).toBe(1);
  }finally{r.stop();unsubscribe();qc.clear();}
});
