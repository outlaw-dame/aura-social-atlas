import {describe,expect,test} from 'bun:test';
import {QueryClient,QueryObserver} from '@tanstack/react-query';
import {readFileSync} from 'node:fs';
import {canonicalSpotlightSource,spotlightSourceIntent,spotlightSourceKey,followedReadDeadline} from '../src/lib/spotlight-source';
import {selectedDiscoveryQueryKey,registerSelectedDiscovery,receiveSelectedDiscovery} from '../src/components/social/selected-discovery-reconciliation';
import {createIngestionReconciler} from '../src/components/social/ingestion-reconciliation';
import {startFollowedRefresh} from '../src/components/social/followed-refresh';
import {projectFollowedIncrement} from '../src/lib/ingestion-journal-client';
import {admitFollowedRead,type FollowedReadLocks} from '../src/components/social/followed-tab-admission';
import {followedWindowReceipts,pruneFollowedWindows} from '../src/lib/ingestion-followed-windows';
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


test('ordinary refresh uses the absolute read deadline through expiry, journal writes and visibility',async()=>{
  const qc=new QueryClient();let time=now,visible=true,reads=0,active=true;
  let timer:{at:number;run:()=>void}|undefined,visibility=()=>{};
  const clock={now:()=>time,visible:()=>visible,later:(run:()=>void,delay:number)=>{
    const job={at:time+delay,run};timer=job;return ()=>{if(timer===job)timer=undefined;};
  },onVisibility:(run:()=>void)=>{visibility=run;return ()=>{visibility=()=>{};};}};
  const advance=(to:number)=>{time=to;const job=timer;if(job&&job.at<=time){timer=undefined;job.run();}};
  qc.setQueryData(followKey,data,{updatedAt:now});
  const observer=new QueryObserver(qc,{queryKey:followKey,queryFn:async()=>{reads++;return data;},staleTime:Infinity,refetchInterval:false,retry:false});
  const unsubscribe=observer.subscribe(()=>{});
  const stop=startFollowedRefresh(qc,followKey,()=>active,clock);
  const withdraw=()=>qc.setQueryData(followKey,{items:[],moderation:null},{updatedAt:now});
  try{
    expect(timer?.at).toBe(now+120000);
    advance(now+30000);withdraw();
    expect(timer?.at).toBe(now+120000);
    advance(now+60000);withdraw();
    await qc.invalidateQueries({queryKey:followKey,exact:true,refetchType:'none'},{cancelRefetch:false});
    expect(timer?.at).toBe(now+120000);expect(reads).toBe(0);
    visible=false;visibility();expect(timer).toBeUndefined();
    advance(now+119999);expect(reads).toBe(0);
    visible=true;visibility();expect(timer?.at).toBe(now+120000);
    advance(now+120000);expect(reads).toBe(1);
    await observer.getCurrentQuery().promise;
    active=false;visibility();expect(timer).toBeUndefined();
  }finally{stop();unsubscribe();qc.clear();}
});

test('a failed read starts a bounded retry cadence, and pending reads never create a timer',async()=>{
  const qc=new QueryClient();const stamp=Date.now();let reads=0;
  let timer:{at:number;run:()=>void}|undefined;
  const clock={now:()=>stamp,visible:()=>true,later:(run:()=>void,delay:number)=>{
    const job={at:stamp+delay,run};timer=job;return ()=>{if(timer===job)timer=undefined;};
  },onVisibility:()=>()=>{}};
  qc.setQueryData(followKey,data,{updatedAt:stamp-120000});
  let reject!:(reason:Error)=>void;
  const observer=new QueryObserver(qc,{queryKey:followKey,queryFn:()=>{reads++;return new Promise<IngestionSpotlightResult>((_,r)=>{reject=r;});},staleTime:Infinity,retry:false});
  const unsubscribe=observer.subscribe(()=>{});
  const stop=startFollowedRefresh(qc,followKey,()=>true,clock);
  try{
    expect(timer?.at).toBe(stamp);const job=timer!;timer=undefined;job.run();
    expect(reads).toBe(1);expect(timer).toBeUndefined();
    const pending=observer.getCurrentQuery().promise;
    reject(Error('provider unavailable'));await pending?.catch(()=>undefined);
    expect(qc.getQueryState(followKey)?.status).toBe('error');
    expect(timer?.at).toBeGreaterThanOrEqual(stamp+120000);
  }finally{stop();unsubscribe();qc.clear();}
});

test('expiry before the initial read completes retains a recovery deadline',async()=>{
  const qc=new QueryClient();let time=now,reads=0;
  let timer:{at:number;run:()=>void}|undefined;
  const clock={now:()=>time,visible:()=>true,later:(run:()=>void,delay:number)=>{
    const job={at:time+delay,run};timer=job;return ()=>{if(timer===job)timer=undefined;};
  },onVisibility:()=>()=>{}};
  const observer=new QueryObserver(qc,{queryKey:followKey,queryFn:({signal})=>{
    reads++;return new Promise<IngestionSpotlightResult>((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true}));
  },staleTime:Infinity,retry:false});
  const unsubscribe=observer.subscribe(()=>{});
  const stop=startFollowedRefresh(qc,followKey,()=>true,clock);
  const r=createIngestionReconciler(qc,owner,()=>time,{queryKey:followKey,memoryOnly:true,withdrawUnproven:true,current:()=>true,read:async()=>({state:'reset'})});
  try{
    expect(reads).toBe(1);expect(timer).toBeUndefined();
    await r.receive(null);
    expect(qc.getQueryData<IngestionSpotlightResult>(followKey)?.moderation).toBeNull();
    expect(qc.getQueryState(followKey)?.dataUpdatedAt).toBe(now);
    expect(timer?.at).toBe(now+120000);
    time=now+120000;timer!.run();expect(reads).toBe(2);
  }finally{r.stop();stop();unsubscribe();qc.clear();}
});

const replacement:IngestionSpotlightResult={moderation:true,coverageLimited:true,items:[{...data.items[0]!,identityHash:h('d'),item:{...data.items[0]!.item,id:'new'},subject:{...data.items[0]!.subject,id:'new'}}],sync:{scope:h('a'),revision:h('f'),expiresAt:now+110000,receipt:'newproof.'+h('e')}};
test('incremental replacement must match exact revision and scope and exclude old identities',()=>{
  const projected=projectFollowedIncrement(data,replacement,h('f'),now)!;
  expect(projected).toEqual(replacement);expect(projected).not.toBe(replacement);
  expect(followedReadDeadline(projected,now-1000,now)).toBe(data.sync!.expiresAt);
  for(const bad of [{...replacement,sync:{...replacement.sync!,scope:h('d')}},{...replacement,sync:{...replacement.sync!,revision:h('a')}},{...replacement,sync:{...replacement.sync!,receipt:data.sync!.receipt}},{...replacement,items:[{...replacement.items[0]!,identityHash:h('c')}]},{...replacement,items:[{...replacement.items[0]!,identityHash:undefined}]},{...replacement,items:[replacement.items[0]!,replacement.items[0]!]},{...replacement,moderation:null},{...replacement,sourceUnavailable:true}]){
    expect(projectFollowedIncrement(data,bad,h('f'),now)).toBeNull();
  }
  expect(projectFollowedIncrement(data,replacement,h('f'),data.sync!.expiresAt)).toBeNull();
});
test('incremental replacement uses one request, drops old window synchronously and preserves full refresh deadline',async()=>{
  const qc=new QueryClient();qc.setQueryData(followKey,data,{updatedAt:now-1000});qc.setQueryData(tagKey,data);
  let release!:(value:unknown)=>void,reads=0,journals=0,full=0;
  const observer=new QueryObserver(qc,{queryKey:followKey,queryFn:async()=>{full++;return data;},staleTime:Infinity,structuralSharing:false}),unsubscribe=observer.subscribe(()=>{});
  const r=createIngestionReconciler(qc,owner,()=>now,{queryKey:followKey,checkpointSlot:'selected',memoryOnly:true,withdrawUnproven:true,current:()=>true,positionCurrent:(rev,pos)=>rev===h('f')&&pos.offset==='batch2',read:async()=>{journals++;return {state:'reset'};},incrementalRead:receipt=>{reads++;expect(receipt).toBe(data.sync!.receipt);return new Promise(resolve=>{release=resolve;});}});
  try{
    const task=r.receive(h('f'),{hub,offset:'batch2'});
    expect(qc.getQueryData<IngestionSpotlightResult>(followKey)?.items).toEqual([]);
    expect(reads).toBe(1);release(replacement);await task;
    expect(qc.getQueryData(followKey)).toEqual(replacement);expect(qc.getQueryData(tagKey)).toBe(data);
    expect(followedReadDeadline(qc.getQueryData(followKey),now-1000,now)).toBe(data.sync!.expiresAt);
    expect(qc.getQueryState(followKey)?.dataUpdatedAt).toBe(now-1000);
    expect(journals).toBe(0);expect(full).toBe(0);
    await r.receive(h('f'),{hub,offset:'batch2'});expect(reads).toBe(1);
  }finally{r.stop();unsubscribe();qc.clear();}
});
test('newer hint, retired owner or full read fences late incremental completion',async()=>{
  for(const cause of ['hint','retire','full','expiry'] as const){
    const qc=new QueryClient();qc.setQueryData(followKey,data,{updatedAt:now-1000});
    const observer=new QueryObserver(qc,{queryKey:followKey,queryFn:async()=>data,staleTime:Infinity,structuralSharing:false}),unsubscribe=observer.subscribe(()=>{});
    let release!:(value:unknown)=>void,active=true,revision=h('f'),clock=now;
    const r=createIngestionReconciler(qc,owner,()=>clock,{queryKey:followKey,checkpointSlot:'selected',memoryOnly:true,withdrawUnproven:true,current:()=>active,positionCurrent:rev=>rev===revision,read:async()=>{throw Error('unexpected journal');},incrementalRead:()=>new Promise(resolve=>{release=resolve;})});
    try{
      const task=r.receive(h('f'),{hub,offset:'batch2'});
      if(cause==='hint'){revision=h('e');await r.receive(revision,{hub,offset:'batch3'});}
      else if(cause==='retire'){active=false;r.stop();}
      else if(cause==='full')qc.setQueryData(followKey,data,{updatedAt:now});
      else clock=data.sync!.expiresAt;
      release(replacement);await task;
      expect(qc.getQueryData(followKey)).not.toEqual(replacement);
      if(cause==='full')expect(qc.getQueryData(followKey)).toBe(data);
      else expect(qc.getQueryData<IngestionSpotlightResult>(followKey)?.items).toEqual([]);
    }finally{r.stop();unsubscribe();qc.clear();}
  }
});

test('chained incremental replacements cannot renew the earliest receipt deadline',()=>{
  const short={...data,sync:{...data.sync!,expiresAt:now+40000}};
  const first=projectFollowedIncrement(short,replacement,h('f'),now)!;
  expect(first.sync!.expiresAt).toBe(replacement.sync!.expiresAt);
  expect(followedReadDeadline(first,now-1000,now)).toBe(now+40000);
  const third:IngestionSpotlightResult={...replacement,items:[{...replacement.items[0]!,identityHash:h('a'),item:{...replacement.items[0]!.item,id:'third'},subject:{...replacement.items[0]!.subject,id:'third'}}],sync:{...replacement.sync!,revision:h('e'),receipt:'third.'+h('e'),expiresAt:now+120000}};
  const second=projectFollowedIncrement(first,third,h('e'),now+30000)!;
  expect(second).not.toBeNull();expect(followedReadDeadline(second,now-1000,now+30000)).toBe(now+40000);
  expect(followedReadDeadline(second,now-1000,now+40000)).toBe(now+40000);
  expect(projectFollowedIncrement(first,third,h('e'),now+40000)).toBeNull();
});

function peerLocks():FollowedReadLocks{
  const held=new Set<string>();
  return {request:async(name,options,callback)=>{
    expect(options).toEqual({mode:'exclusive',ifAvailable:true});
    if(held.has(name))return callback(null);
    held.add(name);try{return await callback({name});}finally{held.delete(name);}
  }};
}
test('cross-tab admission is nonqueued, owner isolated, and does not retry after failure',async()=>{
  const locks=peerLocks();let release!:(value:string)=>void,reads=0;
  const first=admitFollowedRead(owner,()=>true,()=>{reads++;return new Promise<string>(resolve=>{release=resolve;});},locks);
  expect(await admitFollowedRead(owner,()=>true,async()=>{reads++;return 'peer';},locks)).toEqual({admitted:false});
  expect(await admitFollowedRead(hub,()=>true,async()=>{reads++;return 'other';},locks)).toEqual({admitted:true,value:'other'});
  release('first');expect(await first).toEqual({admitted:true,value:'first'});
  expect(await admitFollowedRead(owner,()=>true,async()=>{reads++;throw Error('provider failure');},locks)).toEqual({admitted:true,value:null});
  expect(reads).toBe(3);
  const broken:FollowedReadLocks={request:async(_name,_options,callback)=>{await callback({});throw Error('lock transport failed');}};
  expect(await admitFollowedRead(owner,()=>true,async()=>{reads++;return 'once';},broken)).toEqual({admitted:false});
  expect(reads).toBe(4);
  expect(await admitFollowedRead(owner,()=>true,async()=>{reads++;return 'unsupported';},null)).toEqual({admitted:true,value:'unsupported'});
  expect(reads).toBe(5);
});
test('two live Followed controllers share optional admission without copying bodies or scheduling a fallback',async()=>{
  const locks=peerLocks(),first=new QueryClient(),second=new QueryClient();let release!:(value:unknown)=>void,reads=0,full=0,disk=0;
  const observers=[first,second].map(qc=>{qc.setQueryData(followKey,data,{updatedAt:now-1000});const o=new QueryObserver(qc,{queryKey:followKey,queryFn:async()=>{full++;return data;},staleTime:Infinity,structuralSharing:false});return o.subscribe(()=>{});});
  const controllers=[first,second].map(qc=>createIngestionReconciler(qc,owner,()=>now,{queryKey:followKey,checkpointSlot:'selected',withdrawUnproven:true,current:()=>true,positionCurrent:()=>true,locks,storage:{read:async()=>{disk++;return {generation:null,checkpoint:null};},withdraw:async()=>{disk++;return true;},commit:async()=>{disk++;return true;},clear:async()=>{disk++;}},read:async()=>{throw Error('unexpected journal');},incrementalRead:()=>{reads++;return new Promise(resolve=>{release=resolve;});}}));
  try{
    const task=controllers[0]!.receive(h('f'),{hub,offset:'batch2'});
    await controllers[1]!.receive(h('f'),{hub,offset:'batch2'});
    expect(second.getQueryData<IngestionSpotlightResult>(followKey)?.items).toEqual([]);
    expect(reads).toBe(1);expect(disk).toBe(1);
    release(replacement);await task;
    expect(first.getQueryData(followKey)).toEqual(replacement);
    expect(second.getQueryData<IngestionSpotlightResult>(followKey)?.moderation).toBeNull();
    expect(second.getQueryState(followKey)?.dataUpdatedAt).toBe(now-1000);expect(full).toBe(0);
  }finally{controllers.forEach(r=>r.stop());observers.forEach(stop=>stop());first.clear();second.clear();}
});

test('atomic append, shared batch withdrawal and surviving single window use the same cache and cadence',async()=>{
  const qc=new QueryClient();let time=now,appendReads=0,batchReads=0,singleReads=0,full=0,ordinary=0;
  const prior={...data,sync:{...data.sync!,expiresAt:now+40000}};
  qc.setQueryData(followKey,prior,{updatedAt:now-1000});
  const observer=new QueryObserver(qc,{queryKey:followKey,queryFn:async()=>{full++;return data;},staleTime:Infinity,structuralSharing:false}),unsubscribe=observer.subscribe(()=>{});
  const delta=(previous:string,revision:string,receipt:string)=>({state:'delta',previous,revision,withdraw:[],needsRead:true,receipt});
  const r=createIngestionReconciler(qc,owner,()=>time,{queryKey:followKey,checkpointSlot:'selected',memoryOnly:true,withdrawUnproven:true,current:()=>true,positionCurrent:()=>true,
    incrementalRead:async()=>{ordinary++;return replacement;},
    appendRead:async receipt=>{appendReads++;expect(receipt).toBe(prior.sync.receipt);return {state:'append',revision:h('f'),withdrawal:delta(h('b'),h('f'),'survivor.'+h('e')),addition:replacement};},
    batchRead:async receipts=>{batchReads++;expect(receipts).toEqual(['survivor.'+h('e'),replacement.sync!.receipt]);return {state:'batch',revision:h('a'),windows:[delta(h('f'),h('a'),'oldnext.'+h('e')),delta(h('f'),h('a'),'newnext.'+h('e'))]};},
    read:async receipt=>{singleReads++;expect(receipt).toBe('newnext.'+h('e'));return delta(h('a'),h('9'),'newfinal.'+h('e'));},
  });
  try{
    await r.receive(h('f'),{hub,offset:'batch2'});
    const first=qc.getQueryData<IngestionSpotlightResult>(followKey)!;
    expect(first.items.map(x=>x.item.id)).toEqual(['one','new']);expect(first.sync).toBeUndefined();
    expect(followedWindowReceipts(first,time)?.receipts).toHaveLength(2);
    time+=30000;await r.receive(h('a'),{hub,offset:'batch3'});
    const second=qc.getQueryData<IngestionSpotlightResult>(followKey)!;
    expect(second.items.map(x=>x.item.id)).toEqual(['one','new']);
    time=now+60000;
    expect(pruneFollowedWindows(second,time)?.items.map(x=>x.item.id)).toEqual(['new']);
    await r.receive(h('9'),{hub,offset:'batch4'});
    const third=qc.getQueryData<IngestionSpotlightResult>(followKey)!;
    expect(third.items.map(x=>x.item.id)).toEqual(['new']);expect(followedWindowReceipts(third,time)?.receipts).toEqual(['newfinal.'+h('e')]);
    expect(qc.getQueryState(followKey)?.dataUpdatedAt).toBe(now-1000);
    expect([appendReads,batchReads,singleReads,ordinary,full]).toEqual([1,1,1,0,0]);
  }finally{r.stop();unsubscribe();qc.clear();}
});
