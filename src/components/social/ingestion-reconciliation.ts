import type {QueryClient} from '@tanstack/react-query';
import {followedReadDeadline} from '@/lib/spotlight-source';
import {followedWindowReceipts,followedWindowNextExpiry,pruneFollowedWindows,projectFirstFollowedAppend,projectFollowedWindowBatch} from '@/lib/ingestion-followed-windows';
import type {IngestionSpotlightResult} from '@/lib/ingestion-spotlight';
import {advanceJournalCheckpoint,journalIdentities,projectBrowserJournal,projectFollowedIncrement,validDiscoveryPosition,validJournalReceipt,type DiscoveryStreamPosition} from '@/lib/ingestion-journal-client';
import type {DiscoveryCheckpointSlot} from '@/lib/semantic/index-store';
import type {DiscoveryCheckpointRead} from '@/lib/semantic/discovery-checkpoint-store';
import type {DiscoveryCheckpoint} from '@/lib/semantic/discovery-checkpoint';
import {beginDiscoveryJournal,retireDiscoveryJournal} from './discovery-journal-fence';
import {admitFollowedRead,type FollowedReadLocks} from './followed-tab-admission';
const REVISION=/^[a-f0-9]{64}$/;
export const INGESTION_REFRESH_MS=120_000;
export const INGESTION_JOURNAL_MIN_MS=30_000;
export function ingestionRevision(value:unknown):string|null|undefined{
  return value===null?null:typeof value==='string'&&REVISION.test(value)?value:undefined;
}
/** The Durable Streams cursor belongs to the complete batch. Coalesce
 * replayed positive hints to its final valid revision; expiration wins even
 * if a later positive hint appears. Owner retirement events supersede
 * positive reconciliation, since their async cache withdrawal has begun. */
export function discoveryBatchRevision(items:readonly unknown[]):string|null|undefined{
  let last:string|undefined,barrier=false;
  for(const raw of items){
    if(!raw||typeof raw!=='object'||Array.isArray(raw))continue;
    const event=raw as Record<string,unknown>;
    if(event.type==='moderation'||event.type==='resync'||event.type==='off'||event.type==='rotate')barrier=true;
    if(event.type!=='discovery-revision')continue;
    const revision=ingestionRevision(event.revision);
    if(revision===null)return null;
    if(revision!==undefined)last=revision;
  }
  return barrier?undefined:last;
}
type CheckpointStorage={
  read:(owner:string,scope:string)=>Promise<DiscoveryCheckpointRead>;
  commit:(owner:string,expected:DiscoveryCheckpointRead,next:DiscoveryCheckpoint,current:()=>boolean)=>Promise<boolean>;
  withdraw:(owner:string,expected:DiscoveryCheckpointRead,current:()=>boolean)=>Promise<boolean>;
  clear:(owner:string)=>Promise<void>;
};
type JournalOptions={read:(receipt:string)=>Promise<unknown>;locks?:FollowedReadLocks|null;incrementalRead?:(receipt:string)=>Promise<unknown>;appendRead?:(receipt:string)=>Promise<unknown>;batchRead?:(receipts:[string,string])=>Promise<unknown>;current:()=>boolean;positionCurrent?:(revision:string,position:DiscoveryStreamPosition)=>boolean;storage?:CheckpointStorage;queryKey?:readonly unknown[];memoryOnly?:boolean;checkpointSlot?:DiscoveryCheckpointSlot;withdrawUnproven?:boolean};
const browserStorage=(slot:DiscoveryCheckpointSlot):CheckpointStorage=>({
  read:async(owner,scope)=>(await import('@/lib/semantic/discovery-checkpoint-store')).readDiscoveryCheckpointState(owner,scope,slot),
  commit:async(owner,expected,next,current)=>(await import('@/lib/semantic/discovery-checkpoint-store')).commitDiscoveryCheckpoint(owner,expected,next,current,slot),
  withdraw:async(owner,expected,current)=>(await import('@/lib/semantic/discovery-checkpoint-store')).withdrawDiscoveryCheckpointIfCurrent(owner,expected,current,slot),
  clear:async(owner)=>(await import('@/lib/semantic/discovery-checkpoint-store')).clearDiscoveryCheckpoint(owner),
});
/** Owner-specific cache only. Live hints are not authorization. A journal
 * request may only subtract from the exact previously authorized cache.
 * Its receipt stays in memory, not in IndexedDB or stream resume storage. */
export function createIngestionReconciler(qc:QueryClient,owner:string,now=Date.now,options?:JournalOptions){
  const queryKey=options?.queryKey??['spotlight-viewer',owner,'ingestion'] as const;
  const exact={queryKey,exact:true};
  let last:string|null|undefined,nextAt=0,nextJournalAt=0,stopped=false,pending=false;
  const slot=options?.checkpointSlot??'recent';
  const storage=options?.memoryOnly?undefined:options?.storage??(typeof indexedDB!=='undefined'?browserStorage(slot):undefined);
  const active=()=>!stopped&&(!options||options.current());
  async function invalidate(){
    const state=qc.getQueryState(queryKey);
    if(!state||!active())return;
    const time=now();
    const due=state.fetchStatus==='idle'&&time>=nextAt&&time-state.dataUpdatedAt>=INGESTION_REFRESH_MS;
    if(due)nextAt=time+INGESTION_REFRESH_MS;
    await qc.invalidateQueries({...exact,refetchType:due?'active':'none'},{cancelRefetch:false});
  }
  async function applyJournal(hint:string,position?:DiscoveryStreamPosition){
    const state=qc.getQueryState<IngestionSpotlightResult>(queryKey);
    const prior=state?.data,sync=prior?.sync;
    if(!options||pending||!active()||!prior||!validJournalReceipt(sync,now())||!journalIdentities(prior)||
       state?.fetchStatus!=='idle'||!qc.getQueryCache().find(exact)?.isActive()||now()<nextJournalAt)return false;
    const read=beginDiscoveryJournal(qc,owner);
    const current=()=>active()&&read.current()&&(!position||!options.positionCurrent||options.positionCurrent(hint,position))&&qc.getQueryData(queryKey)===prior&&
      qc.getQueryState(queryKey)?.dataUpdatedAt===state.dataUpdatedAt&&qc.getQueryState(queryKey)?.fetchStatus==='idle';
    pending=true;nextJournalAt=now()+INGESTION_JOURNAL_MIN_MS;
    try{
      // Capture the withdrawal generation BEFORE network work. If storage
      // is unavailable, the live cache still reconciles but no disk write.
      let expected:DiscoveryCheckpointRead|undefined;
      if(storage&&validDiscoveryPosition(position)){
        try{expected=await storage.read(owner,sync.scope);}catch{/* optional */}
      }
      if(!current())return true;
      let answer:unknown;
      if(options.withdrawUnproven){
        const admitted=await admitFollowedRead(owner,current,()=>options.read(sync.receipt),options.locks);
        if(!current())return true;
        if(!admitted.admitted){
          // A peer owns optional admission. Do not delete its shared disk
          // checkpoint, wait for it, copy its body, or start a fallback read.
          qc.setQueryData<IngestionSpotlightResult>(queryKey,{items:[],moderation:null,coverageLimited:true},{updatedAt:state.dataUpdatedAt});
          return true;
        }
        answer=admitted.value;
      }else try{answer=await options.read(sync.receipt);}catch{answer=null;}
      if(!current())return true;
      const projection=projectBrowserJournal(prior,answer,now());
      if(projection.state==='current')return false;
      // A reset or mismatched hub must not leave a stale checkpoint. Use
      // compare-and-delete, not unconditional deletion of another tab's work.
      if(storage&&expected?.checkpoint&&validDiscoveryPosition(position)){
        try{
          const next=projection.state==='delta'&&projection.delta.revision===hint?advanceJournalCheckpoint(expected.checkpoint,sync,journalIdentities(prior)!,projection,position,now()):null;
          if(next)await storage.commit(owner,expected,next,current);
          else await storage.withdraw(owner,expected,current);
        }catch{/* no restoration from disk; cache withdrawal still applies */}
      }
      if(!current())return true;
      // Preserve the original fetch timestamp: journal replies do not renew
      // authorization or postpone the ordinary refresh cadence.
      qc.setQueryData<IngestionSpotlightResult>(queryKey,projection.state==='delta'?projection.result:{items:[],moderation:null},{updatedAt:state.dataUpdatedAt});
      await invalidate();
      return true;
    }finally{pending=false;read.finish();}
  }
  /** One optional request under the existing deadline and admission. A
   * direct prior may use new-only replacement or atomic append; an attached
   * aggregate may only reconcile its exact independently signed windows. */
  async function replaceIncrementally(hint:string,position?:DiscoveryStreamPosition){
    const state=qc.getQueryState<IngestionSpotlightResult>(queryKey),prior=state?.data,sync=prior?.sync;
    if(!options?.incrementalRead||!options.withdrawUnproven||slot!=='selected'||pending||!active()||!prior||!state)return false;
    const envelope=followedWindowReceipts(prior,now()),aggregate=followedWindowNextExpiry(prior)!==null;
    const deadline=()=>aggregate?Math.min(followedWindowNextExpiry(prior)??0,followedReadDeadline(prior,state.dataUpdatedAt,now())):followedReadDeadline(prior,state.dataUpdatedAt,now());
    if((aggregate?(!options.appendRead||!options.batchRead||!envelope||envelope.revision===hint):(!validJournalReceipt(sync,now())||!journalIdentities(prior)?.size))||deadline()<=now()||
      state.fetchStatus!=='idle'||state.status!=='success'||
      !qc.getQueryCache().find(exact)?.isActive()||now()<nextJournalAt||!validDiscoveryPosition(position)||
      !options.positionCurrent?.(hint,position))return false;
    pending=true;nextJournalAt=now()+INGESTION_JOURNAL_MIN_MS;
    const read=beginDiscoveryJournal(qc,owner);
    const updatedAt=state.dataUpdatedAt;
    // Synchronously remove the old visible window. Preserve its deadline.
    qc.setQueryData<IngestionSpotlightResult>(queryKey,{items:[],moderation:null,coverageLimited:true},{updatedAt});
    const marker=qc.getQueryData(queryKey),count=qc.getQueryState(queryKey)?.dataUpdateCount;
    const current=()=>active()&&read.current()&&last===hint&&options.positionCurrent?.(hint,position)===true&&
      qc.getQueryCache().find(exact)?.isActive()===true&&qc.getQueryData(queryKey)===marker&&
      qc.getQueryState(queryKey)?.dataUpdateCount===count&&qc.getQueryState(queryKey)?.dataUpdatedAt===updatedAt&&
      qc.getQueryState(queryKey)?.fetchStatus==='idle'&&qc.getQueryState(queryKey)?.status==='success'&&
      deadline()>now();
    try{
      const admitted=await admitFollowedRead(owner,current,async()=>{
      // Old disk metadata is non-renderable. Compare-and-delete only its
      // captured exact scope/revision; never overwrite another tab's work.
      // Optional storage cannot hold the network path indefinitely.
      if(storage&&!aggregate&&sync){
        let timer:ReturnType<typeof setTimeout>|undefined;
        try{
          const expected=await Promise.race([storage.read(owner,sync.scope),new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),200);})]);
          if(current()&&expected?.checkpoint?.revision===sync.revision){
            void storage.withdraw(owner,expected,current).catch(()=>undefined);
          }
        }catch{/* no positive checkpoint from incremental results */}finally{clearTimeout(timer);}
      }
      if(!current())return null;
      if(aggregate&&envelope){
        const receipts=envelope.receipts;
        if(receipts.length===2)return options.batchRead!([receipts[0]!,receipts[1]!]);
        if(receipts.length===1)return {state:'batch',revision:hint,windows:[await options.read(receipts[0]!)]};
        return null;
      }
      if(!sync)return null;
      return options.appendRead?options.appendRead(sync.receipt):options.incrementalRead!(sync.receipt);
      },options.locks);
      if(!current()||!admitted.admitted)return true;
      const replacement=aggregate?projectFollowedWindowBatch(prior,admitted.value,hint,now()):options.appendRead?projectFirstFollowedAppend(prior,admitted.value,hint,updatedAt,now()):projectFollowedIncrement(prior,admitted.value,hint,now());
      if(replacement)qc.setQueryData<IngestionSpotlightResult>(queryKey,replacement,{updatedAt});
      // No fallback network burst: the unchanged full-read deadline recovers.
      return true;
    }finally{pending=false;read.finish();}
  }
  return {
    /** Positive selected-source hints must still reset Recent's expiry
     * deduplication state, without starting a second provider read. */
    async noteSelectedRevision(value:unknown){
      const revision=ingestionRevision(value);
      if(!active()||typeof revision!=='string')return;
      last=revision;
      await qc.invalidateQueries({...exact,refetchType:'none'},{cancelRefetch:false});
    },
    async receive(value:unknown,position?:DiscoveryStreamPosition){
      const revision=ingestionRevision(value);
      if(!active()||revision===undefined)return;
      // An already observed expiry must still withdraw a newly populated
      // cache; positive replay remains deduplicated.
      if(revision===last&&(revision!==null||!qc.getQueryData<IngestionSpotlightResult>(queryKey)?.moderation))return;
      last=revision;
      if(revision===null){
        retireDiscoveryJournal(qc,owner);
        await qc.cancelQueries(exact);
        // A newer positive hint is not proof that the cached content was
        // reauthorized. Always finish withdrawal unless this owner retired.
        if(!active())return;
        const state=qc.getQueryState(queryKey);
        qc.setQueriesData(exact,{items:[],moderation:null},options?.withdrawUnproven?{updatedAt:state?.dataUpdatedAt||now()}:undefined);
        if(storage&&slot==='recent'){try{await storage.clear(owner);}catch{/* optional */}}
        await qc.invalidateQueries({...exact,refetchType:'none'});
        return;
      }
      let data=qc.getQueryData<IngestionSpotlightResult>(queryKey);
      if(options?.withdrawUnproven&&data){
        const pruned=pruneFollowedWindows(data,now());
        if(pruned&&pruned!==data&&active()&&qc.getQueryData(queryKey)===data){
          const at=qc.getQueryState(queryKey)?.dataUpdatedAt;
          qc.setQueryData(queryKey,pruned,{updatedAt:at});data=qc.getQueryData<IngestionSpotlightResult>(queryKey);
        }
      }
      const knownRevision=data&&(followedWindowReceipts(data,now())?.revision??data.sync?.revision);
      if(knownRevision&&knownRevision!==revision){
        if(options?.incrementalRead){if(await replaceIncrementally(revision,position))return;}
        else if(await applyJournal(revision,position))return;
      }
      // Followed authority can change independently of the ordinary index.
      // On a changed hint, no usable proof (including a throttled/pending
      // journal) means withdrawal, not stale display until the next fetch.
      // Preserve the original timestamp and existing refresh budget.
      if(options?.withdrawUnproven&&data?.moderation===true&&knownRevision!==revision&&active()&&qc.getQueryData(queryKey)===data){
        const state=qc.getQueryState(queryKey);
        qc.setQueryData<IngestionSpotlightResult>(queryKey,{items:[],moderation:null,coverageLimited:true},{updatedAt:state?.dataUpdatedAt});
      }
      await invalidate();
    },
    stop(){stopped=true;if(!options?.memoryOnly&&slot==='recent')retireDiscoveryJournal(qc,owner);},
  };
}
