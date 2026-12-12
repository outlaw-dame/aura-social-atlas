import {describe,expect,test} from 'bun:test';
import {QueryClient,QueryObserver} from '@tanstack/react-query';
import {readFileSync} from 'node:fs';
import {createIngestionReconciler} from '../src/components/social/ingestion-reconciliation';
import {registerSelectedDiscovery,receiveSelectedDiscovery,selectedDiscoveryQueryKey} from '../src/components/social/selected-discovery-reconciliation';
import {currentLiveConnection} from '../src/components/social/live-connection-fence';
import {observeDiscoveryPosition,observedDiscoveryPosition} from '../src/components/social/discovery-journal-fence';
import type {IngestionSpotlightResult} from '../src/lib/ingestion-spotlight';
const owner='00000000-0000-4000-8000-000000000001',hub='00000000-0000-4000-8000-000000000002';
const h=(c:string)=>c.repeat(64),now=100000,position={hub,offset:'batch_2'};
const tag={kind:'tag',tag:'gardening'} as const,instance={kind:'instance',host:'example.org'} as const;
const recent=['spotlight-viewer',owner,'ingestion'],tagKey=selectedDiscoveryQueryKey(owner,tag,1),instanceKey=selectedDiscoveryQueryKey(owner,instance,1);
const data:IngestionSpotlightResult={moderation:true,items:[{item:{id:'one',source:'Bonfire',title:'One',description:'One',url:'https://example.org/one',provider:'example.org'},subject:{id:'one',paragraphs:['one']},identityHash:h('c')}],sync:{scope:h('a'),revision:h('b'),expiresAt:now+100000,receipt:'proof.'+h('e')}};
describe('selected discovery browser reconciliation',()=>{
 test('exact selected owner/session query and one live registration; retired cleanup cannot stop replacement',async()=>{
   const qc=new QueryClient(),calls:string[]=[];
   const controller=(name:string)=>({receive:async()=>{calls.push(name);},stop:()=>{calls.push('stop:'+name);}});
   const first=registerSelectedDiscovery(qc,owner,()=>true,controller('tag'));
   expect(receiveSelectedDiscovery(qc,'other',h('f'),position)).toBe(false);
   const second=registerSelectedDiscovery(qc,owner,()=>true,controller('instance'));
   first();expect(receiveSelectedDiscovery(qc,owner,h('f'),position)).toBe(true);expect(calls).toContain('instance');
   expect(calls).not.toContain('tag');expect(calls).not.toContain('stop:instance');
   second();expect(receiveSelectedDiscovery(qc,owner,h('f'),position)).toBe(false);
   expect(tagKey).not.toEqual(instanceKey);expect(tagKey).not.toEqual(selectedDiscoveryQueryKey(owner,tag,2));
   qc.clear();
 });
 test('selected delta withdraws only selected cache, no disk activity, preserved observed position on stop',async()=>{
   const qc=new QueryClient();for(const key of [recent,tagKey,instanceKey])qc.setQueryData(key,data,{updatedAt:now-1000});
   const observer=new QueryObserver(qc,{queryKey:tagKey,queryFn:async()=>data,staleTime:Infinity}),unsubscribe=observer.subscribe(()=>{});
   let reads=0,disk=0;
   const r=createIngestionReconciler(qc,owner,()=>now,{queryKey:tagKey,memoryOnly:true,current:()=>true,read:async()=>{reads++;return {state:'delta',previous:h('b'),revision:h('f'),withdraw:[h('c')],needsRead:true,receipt:'next.'+h('e')};},storage:{read:async()=>{disk++;throw Error('disk forbidden')},commit:async()=>{disk++;throw Error('disk forbidden')},withdraw:async()=>{disk++;throw Error('disk forbidden')},clear:async()=>{disk++;throw Error('disk forbidden')}}});
   try{observeDiscoveryPosition(qc,owner,h('f'),position);await r.receive(h('f'),position);
     expect(reads).toBe(1);expect(disk).toBe(0);expect(qc.getQueryData<IngestionSpotlightResult>(tagKey)?.items).toEqual([]);
     expect(qc.getQueryData(recent)).toEqual(data);expect(qc.getQueryData(instanceKey)).toEqual(data);
     expect(qc.getQueryState(tagKey)?.dataUpdatedAt).toBe(now-1000);r.stop();expect(observedDiscoveryPosition(qc,owner)?.position).toEqual(position);
   }finally{unsubscribe();qc.clear();}
 });
 test('selected old in-flight response cannot publish after switching surfaces',async()=>{
   const qc=new QueryClient();qc.setQueryData(tagKey,data,{updatedAt:now-1000});
   const observer=new QueryObserver(qc,{queryKey:tagKey,queryFn:async()=>data,staleTime:Infinity}),unsubscribe=observer.subscribe(()=>{});
   let release!:(v:unknown)=>void;
   const old=createIngestionReconciler(qc,owner,()=>now,{queryKey:tagKey,memoryOnly:true,current:()=>true,read:()=>new Promise(r=>{release=r;})});
   const remove=registerSelectedDiscovery(qc,owner,()=>true,old);
   try{const pending=old.receive(h('f'),position);remove();release({state:'reset'});await pending;expect(qc.getQueryData(tagKey)).toEqual(data);}
   finally{unsubscribe();qc.clear();}
 });
 test('late close, bearer and callbacks cannot act after replacement, abort, stop or session change',()=>{
   const old=new AbortController(),replacement=new AbortController();
   expect(currentLiveConnection(old.signal,old,false,true)).toBe(true);
   expect(currentLiveConnection(old.signal,replacement,false,true)).toBe(false);
   expect(currentLiveConnection(replacement.signal,replacement,false,true)).toBe(true);
   expect(currentLiveConnection(replacement.signal,replacement,true,true)).toBe(false);
   expect(currentLiveConnection(replacement.signal,replacement,false,false)).toBe(false);
   expect(currentLiveConnection(replacement.signal,null,false,true)).toBe(false);
   old.abort();expect(currentLiveConnection(old.signal,old,false,true)).toBe(false);
 });
 test('both views use explicit submit-only selection, no unrelated source or recent checkpoint',()=>{
   const read=(p:string)=>readFileSync('src/components/'+p,'utf8');
   for(const p of ['social/Spotlight.tsx','f7/Discover.tsx'])expect(read(p)).toContain('useCuratedSpotlight(source.selection)');
   const hook=read('social/useCuratedSpotlight.ts');
   expect(hook).toContain("queryKey: selected?selectedKey:['spotlight-viewer', identity, 'ingestion']");
   expect(hook).toContain('if(selected)return selectModeratedSpotlight([],ingestionItems,policy)');
   expect(hook).toContain("captureFullDiscoveryRead(qc,identity,signal,undefined,'selected',selectedKey)");
   expect(hook).toContain("queryKey:selectedKey,checkpointSlot:'selected',current");
   expect(hook).toContain('receipt,...spotlightSourceIntent(selection)');
   const live=read('social/LiveUpdates.tsx');expect(live).toContain('if(connectionCurrent(signal)){retireDiscoveryJournal');
   expect(live).toContain('currentLiveConnection(signal,ctrl,stop,');expect(live).toContain('data.session?.user.id!==user.id');expect(live).toContain('Authorization: ()=>bearer(signal)');expect(live).toContain('if (!connectionCurrent(signal)) return;');
   expect(live).toContain("if(!selected||d.revision===null)");
 });
});
