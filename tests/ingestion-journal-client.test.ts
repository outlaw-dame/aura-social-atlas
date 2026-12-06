import {describe,expect,test} from 'bun:test';
import {QueryClient,QueryObserver} from '@tanstack/react-query';
import {createIngestionReconciler,discoveryBatchRevision} from '../src/components/social/ingestion-reconciliation';
import {retireDiscoveryJournal} from '../src/components/social/discovery-journal-fence';
import {advanceJournalCheckpoint,projectBrowserJournal,validDiscoveryPosition,validJournalReceipt} from '../src/lib/ingestion-journal-client';
import {applyDiscoveryDelta,validDiscoveryCheckpoint,validDiscoveryDelta} from '../src/lib/semantic/discovery-checkpoint';
import type {IngestionSpotlightResult} from '../src/lib/ingestion-spotlight';
import type {DiscoveryCheckpoint} from '../src/lib/semantic/discovery-checkpoint';
const h=(c:string)=>c.repeat(64),now=100000;
const owner='00000000-0000-4000-8000-000000000001',hub='00000000-0000-4000-8000-000000000002';
const key=['spotlight-viewer',owner,'ingestion'];
const position={hub,offset:'batch_2'};
const entry=(id:string,identityHash?:string)=>({item:{id,source:'Bonfire' as const,title:id,description:id,url:'https://example.org/'+id,provider:'example.org'},subject:{id,paragraphs:[id]},...(identityHash?{identityHash}:{})});
const original=():IngestionSpotlightResult=>({items:[entry('one',h('c')),entry('two',h('d')),entry('index-only')],moderation:true,sync:{scope:h('a'),revision:h('b'),expiresAt:now+100000,receipt:'proof.'+h('e')}});
const delta={state:'delta',previous:h('b'),revision:h('f'),withdraw:[h('c')],needsRead:true,receipt:'next.'+h('e')};
const checkpoint:DiscoveryCheckpoint={owner,scope:h('a'),revision:h('b'),hub,offset:'batch_1',identities:[h('c')],needsRead:false,expiresAt:now+100000};
function fixture(){
  const qc=new QueryClient(),data=original();
  qc.setQueryData(key,data,{updatedAt:now-1000});
  const observer=new QueryObserver(qc,{queryKey:key,queryFn:async()=>data,staleTime:Infinity});
  const unsubscribe=observer.subscribe(()=>{});
  return {qc,data,close:()=>{unsubscribe();qc.clear();}};
}
describe('live authenticated journal reconciliation',()=>{
  test('coalesce replay batches to final valid revision, with expiry and retirement precedence',()=>{
    const event=(revision:unknown)=>({type:'discovery-revision',revision});
    expect(discoveryBatchRevision([event(h('b')),event(h('f')),event('malformed')])).toBe(h('f'));
    expect(discoveryBatchRevision([event(h('b')),event(null),event(h('f'))])).toBeNull();
    for(const type of ['moderation','resync','off','rotate']){
      expect(discoveryBatchRevision([event(h('b')),{type},event(h('f'))])).toBeUndefined();
      expect(discoveryBatchRevision([{type},event(null),event(h('f'))])).toBeNull();
    }
    expect(discoveryBatchRevision([null,{},event('bad')])).toBeUndefined();
  });
  test('one coalesced replay request can atomically advance the final batch offset',async()=>{
    const f=fixture(),writes:DiscoveryCheckpoint[]=[],reads:string[]=[];
    const r=createIngestionReconciler(f.qc,owner,()=>now,{current:()=>true,read:async token=>{reads.push(token);return delta;},storage:{
      read:async()=>({generation:null,checkpoint}),commit:async(_uid,_expected,next,current)=>{if(current())writes.push(next);return true;},
      withdraw:async()=>false,clear:async()=>{},
    }});
    try{
      const final=discoveryBatchRevision([{type:'discovery-revision',revision:h('9')},{type:'discovery-revision',revision:h('f')}]);
      await r.receive(final,position);
      expect(reads).toEqual([f.data.sync!.receipt]);
      expect(writes).toEqual([{...checkpoint,revision:h('f'),offset:position.offset,identities:[],needsRead:true}]);
    }finally{r.stop();f.close();}
  });
  test('stream positions use the same exact UUID/offset grammar as persisted checkpoints',()=>{
    expect(validDiscoveryPosition(position)).toBe(true);
    for(const bad of [{hub:'00000000-0000-4000-800000000000002',offset:'batch_2'},{hub,offset:'bad offset'},{hub,offset:''},{hub,offset:'x'.repeat(513)},{hub,offset:'batch_2',extra:true}])expect(validDiscoveryPosition(bad)).toBe(false);
  });
  test('projection is strictly subtractive and never extends expiry',()=>{
    const prior=original(),p=projectBrowserJournal(prior,delta,now);
    expect(p.state).toBe('delta');if(p.state!=='delta')throw Error('expected delta');
    expect(p.result.items.map(x=>x.item.id)).toEqual(['two']);
    expect(p.result.sync?.expiresAt).toBe(prior.sync?.expiresAt);
    expect(prior.items).toHaveLength(3);
    expect(validDiscoveryCheckpoint(checkpoint,now)).toBe(true);
    expect(validJournalReceipt(prior.sync,now)).toBe(true);
    expect(validDiscoveryPosition(position)).toBe(true);
    expect(validDiscoveryDelta(p.delta)).toBe(true);
    expect(p.delta).toEqual({previous:h('b'),revision:h('f'),add:[],change:[],remove:[h('c')]});
    expect(applyDiscoveryDelta(checkpoint,p.delta,hub,position.offset,now)?.identities).toEqual([]);
    const next=advanceJournalCheckpoint(checkpoint,prior.sync!,new Set([h('c'),h('d')]),p,position,now);
    expect(next).toEqual({...checkpoint,revision:h('f'),offset:'batch_2',identities:[],needsRead:true});
    expect(advanceJournalCheckpoint({...checkpoint,hub:owner},prior.sync!,new Set([h('c')]),p,position,now)).toBeNull();
    expect(advanceJournalCheckpoint({...checkpoint,identities:[h('9')]},prior.sync!,new Set([h('c')]),p,position,now)).toBeNull();
  });
  test('malformed or foreign withdrawals, stale predecessor, expiry and receipt reuse reset',()=>{
    for(const answer of [{...delta,withdraw:[h('9')]},{...delta,withdraw:[h('c'),h('c')]},{...delta,previous:h('9')},{...delta,receipt:original().sync!.receipt},{...delta,add:[h('9')]},null,{state:'current',revision:h('9')}])
      expect(projectBrowserJournal(original(),answer,now)).toEqual({state:'reset'});
    expect(projectBrowserJournal(original(),delta,now+100000)).toEqual({state:'reset'});
    expect(projectBrowserJournal(original(),{state:'current',revision:h('b')},now)).toEqual({state:'current'});
  });
  test('exact active query and prior checkpoint advance without refreshing authorization age',async()=>{
    const f=fixture(),calls:string[]=[],writes:DiscoveryCheckpoint[]=[],withdrawals:string[]=[];
    const reconcile=createIngestionReconciler(f.qc,owner,()=>now,{current:()=>true,read:async token=>{calls.push(token);return delta;},storage:{
      read:async()=>({generation:null,checkpoint}),
      commit:async(uid,expected,next,current)=>{if(uid===owner&&expected.checkpoint===checkpoint&&current())writes.push(next);return true;},
      withdraw:async uid=>{withdrawals.push(uid);return true;},clear:async()=>{},
    }});
    try{
      await reconcile.receive(h('f'),position);
      expect(calls).toEqual([f.data.sync!.receipt]);
      expect(writes).toEqual([{...checkpoint,revision:h('f'),offset:'batch_2',identities:[],needsRead:true}]);
      expect(withdrawals).toEqual([]);
      expect(f.qc.getQueryData<IngestionSpotlightResult>(key)?.items.map(x=>x.item.id)).toEqual(['two']);
      expect(f.qc.getQueryState(key)?.dataUpdatedAt).toBe(now-1000);
      await reconcile.receive(h('f'),position);await reconcile.receive(h('9'),position);
      expect(calls).toHaveLength(1);
    }finally{reconcile.stop();f.close();}
  });
  test('newer fetch, moderation withdrawal or stopped session cannot be overwritten by late journal answer',async()=>{
    for(const scenario of ['newer','moderation','stop'] as const){
      const f=fixture();let release!:(v:unknown)=>void;
      const reconcile=createIngestionReconciler(f.qc,owner,()=>now,{current:()=>true,read:()=>new Promise(r=>{release=r;})});
      try{
        const work=reconcile.receive(h('f'),position);
        expect(typeof release).toBe('function');
        if(scenario==='newer')f.qc.setQueryData(key,{items:[entry('fresh')],moderation:true});
        if(scenario==='moderation'){retireDiscoveryJournal(f.qc,owner);f.qc.setQueryData(key,{items:[],moderation:null});}
        if(scenario==='stop')reconcile.stop();
        const before=f.qc.getQueryData(key);release(delta);await work;
        expect(f.qc.getQueryData(key)).toEqual(before);
      }finally{reconcile.stop();f.close();}
    }
  });
  test('a response ahead of the stream hint cannot claim that offset',async()=>{
    const f=fixture(),writes:DiscoveryCheckpoint[]=[],withdrawals:string[]=[];
    const r=createIngestionReconciler(f.qc,owner,()=>now,{current:()=>true,read:async()=>delta,storage:{read:async()=>({generation:null,checkpoint}),commit:async(_uid,_expected,next)=>{writes.push(next);return true;},withdraw:async uid=>{withdrawals.push(uid);return true;},clear:async()=>{}}});
    try{await r.receive(h('9'),position);expect(writes).toEqual([]);expect(withdrawals).toEqual([owner]);expect(f.qc.getQueryData<IngestionSpotlightResult>(key)?.items.map(x=>x.item.id)).toEqual(['two']);}finally{r.stop();f.close();}
  });
  test('reset clears the exact cache; no endpoint call for inactive query',async()=>{
    const qc=new QueryClient();let calls=0;
    qc.setQueryData(key,original(),{updatedAt:now-1000});
    const reconcile=createIngestionReconciler(qc,owner,()=>now,{current:()=>true,read:async()=>{calls++;return {state:'reset'};}});
    try{await reconcile.receive(h('f'));expect(calls).toBe(0);}finally{reconcile.stop();qc.clear();}
    const f=fixture(),r=createIngestionReconciler(f.qc,owner,()=>now,{current:()=>true,read:async()=>{calls++;return {state:'reset'};}});
    try{await r.receive(h('f'));expect(calls).toBe(1);expect(f.qc.getQueryData(key)).toEqual({items:[],moderation:null});}finally{r.stop();f.close();}
  });
});
