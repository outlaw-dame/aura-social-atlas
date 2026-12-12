/** Full-read-only checkpoint initialization. No receipt, verdict, post body
 * or policy text is persisted. The metadata is never used to render content. */
import type {QueryClient} from '@tanstack/react-query';
import type {IngestionSpotlightResult} from '@/lib/ingestion-spotlight';
import type {SpotlightItem} from '@/lib/spotlight';
import type {FilterablePost} from '@/lib/content-filter';
import type {DiscoveryCheckpoint} from '@/lib/semantic/discovery-checkpoint';
import type {DiscoveryCheckpointSlot} from '@/lib/semantic/index-store';
import type {DiscoveryCheckpointRead} from '@/lib/semantic/discovery-checkpoint-store';
import {validDiscoveryCheckpoint} from '@/lib/semantic/discovery-checkpoint';
import {journalIdentities,validJournalReceipt} from '@/lib/ingestion-journal-client';
import {semanticJournalSessionEpoch,semanticSessionCurrent} from '@/lib/semantic/session-fence';
import {compileDiscoveryModeration,spotlightFilterPost,type SpotlightModeration} from '@/lib/spotlight-curation';
import {observedDiscoveryPosition,retireDiscoveryJournal,memoryOnlyDiscoveryWithdrawal,type ObservedDiscoveryPosition} from './discovery-journal-fence';

type Storage={
  read:(owner:string,slot:DiscoveryCheckpointSlot)=>Promise<DiscoveryCheckpointRead>;
  commit:(owner:string,expected:DiscoveryCheckpointRead,next:DiscoveryCheckpoint,current:()=>boolean,slot:DiscoveryCheckpointSlot)=>Promise<boolean>;
};
const browserStorage:Storage={
  read:async(owner,slot)=>(await import('@/lib/semantic/discovery-checkpoint-store')).readDiscoveryCheckpointState(owner,undefined,slot),
  commit:async(owner,expected,next,current,slot)=>(await import('@/lib/semantic/discovery-checkpoint-store')).commitFreshDiscoveryCheckpoint(owner,expected,next,current,slot),
};
type Capture={qc:QueryClient;owner:string;observed:ObservedDiscoveryPosition;expected:DiscoveryCheckpointRead;current:()=>boolean;policy:SpotlightModeration;storage:Storage;slot:DiscoveryCheckpointSlot;key:readonly unknown[]};
type Screening={cleared:ReadonlySet<string>;policyReady:boolean;stillClear:(subjects:readonly FilterablePost[])=>boolean};
const tickets=new WeakMap<IngestionSpotlightResult,Capture>();
const queryKey=(owner:string)=>['spotlight-viewer',owner,'ingestion'] as const;
const policyKey=(owner:string)=>['fedizen-hidden-accounts',owner] as const;
const filterKey=(owner:string)=>['content-filters',owner] as const;
/** Optional storage admission cannot delay the existing provider read beyond
 * 200ms. A timed-out read has no write continuation. */
async function boundedCapture(storage:Storage,owner:string,slot:DiscoveryCheckpointSlot):Promise<DiscoveryCheckpointRead|null>{
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([storage.read(owner,slot).catch(()=>null),new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),200);})]);}
  catch{return null;}finally{clearTimeout(timer);}
}
export async function captureFullDiscoveryRead(qc:QueryClient,owner:string,signal:AbortSignal,storage:Storage|null=typeof indexedDB==='undefined'?null:browserStorage,slot:DiscoveryCheckpointSlot='recent',key:readonly unknown[]=queryKey(owner)):Promise<Capture|null>{
  if(!storage||signal.aborted)return null;
  const epoch=semanticJournalSessionEpoch(owner),observed=observedDiscoveryPosition(qc,owner);
  const hidden=qc.getQueryState<{state:string;policy?:SpotlightModeration}>(policyKey(owner));
  const filter=qc.getQueryState(filterKey(owner));
  const policy=hidden?.data?.policy;
  if(epoch===null||!observed||hidden?.status!=='success'||hidden.data?.state!=='ready'||policy?.domainCoverage!=='complete'||filter?.status!=='success'||!filter.data)return null;
  const current=()=>!signal.aborted&&semanticSessionCurrent(owner,epoch)&&observedDiscoveryPosition(qc,owner)===observed&&
    qc.getQueryState(policyKey(owner))?.status==='success'&&qc.getQueryData(policyKey(owner))===hidden.data&&
    qc.getQueryState(filterKey(owner))?.status==='success'&&qc.getQueryData(filterKey(owner))===filter.data;
  const expected=await boundedCapture(storage,owner,slot);
  return expected&&current()?{qc,owner,observed,expected,current,policy,storage,slot,key:[...key]}:null;
}
/** Attach only to a direct full response, never a cache hit or delta. */
export function attachFullDiscoveryRead(result:IngestionSpotlightResult,capture:Capture|null,now=Date.now()){
  if(capture&&capture.current()&&result.moderation===true&&!result.sourceUnavailable&&validJournalReceipt(result.sync,now)&&
    result.sync.revision===capture.observed.revision&&journalIdentities(result))tickets.set(result,capture);
}
/** Every representation of a persisted identity must pass both screenings
 * and actually survive moderation/dedup/ranking. Match object identity, not
 * an ID which a different source may also use. */
export function screenedCheckpoint(owner:string,result:IngestionSpotlightResult,observed:ObservedDiscoveryPosition,visible:readonly SpotlightItem[],policy:SpotlightModeration,source:Screening,card:Screening,now=Date.now()):{checkpoint:DiscoveryCheckpoint;current:()=>boolean}|null{
  const sync=result.sync,known=journalIdentities(result);
  if(!known||!validJournalReceipt(sync,now)||result.sourceUnavailable||observed.owner!==owner||observed.revision!==sync.revision||
    policy.domainCoverage!=='complete'||!source.policyReady||!card.policyReady)return null;
  const visibleSet=new Set(visible),allows=compileDiscoveryModeration(policy);
  const subjectCounts=new Map<string,number>(),cardCounts=new Map<string,number>();
  for(const e of result.items){
    subjectCounts.set(e.subject.id,(subjectCounts.get(e.subject.id)??0)+1);
    cardCounts.set(e.item.id,(cardCounts.get(e.item.id)??0)+1);
  }
  const identities=new Set(known),sourceSubjects:FilterablePost[]=[],cardSubjects:FilterablePost[]=[];
  for(const e of result.items)if(e.identityHash&&(
    subjectCounts.get(e.subject.id)!==1||cardCounts.get(e.item.id)!==1||
    !source.cleared.has(e.subject.id)||!card.cleared.has(e.item.id)||!visibleSet.has(e.item)||!allows.allowsItem(e.item)))identities.delete(e.identityHash);
  for(const e of result.items)if(e.identityHash&&identities.has(e.identityHash)){
    sourceSubjects.push(e.subject);cardSubjects.push(spotlightFilterPost(e.item));
  }
  const checkpoint:DiscoveryCheckpoint={owner,scope:sync.scope,revision:sync.revision,hub:observed.position.hub,offset:observed.position.offset,
    identities:[...identities].sort(),needsRead:false,expiresAt:sync.expiresAt};
  const current=()=>source.stillClear(sourceSubjects)&&card.stillClear(cardSubjects);
  return validDiscoveryCheckpoint(checkpoint,now)&&current()?{checkpoint,current}:null;
}
export async function seedScreenedDiscoveryRead(qc:QueryClient,owner:string,result:IngestionSpotlightResult,visible:readonly SpotlightItem[],source:Screening,card:Screening,now=Date.now):Promise<boolean>{
  const capture=tickets.get(result);
  if(!capture||capture.qc!==qc||capture.owner!==owner)return false;
  // At most one attempt per full response, even with multiple UI observers.
  tickets.delete(result);
  const current=()=>capture.current()&&qc.getQueryData(capture.key)===result&&
    qc.getQueryState(capture.key)?.fetchStatus==='idle'&&qc.getQueryState(capture.key)?.status==='success'&&
    !!qc.getQueryCache().find({queryKey:capture.key,exact:true})?.isActive();
  if(!current())return false;
  const prepared=screenedCheckpoint(owner,result,capture.observed,visible,capture.policy,source,card,now());
  if(!prepared)return false;
  return capture.storage.commit(owner,capture.expected,prepared.checkpoint,()=>current()&&prepared.current()&&prepared.checkpoint.expiresAt>now(),capture.slot).catch(()=>false);
}

/** The root live consumer owns one policy watcher. Retire on meaningful
 * changes to already observed policy snapshots, not every fetch-status tick.
 * No provider work, no policy text persisted, no owner-wide cache scan. */
export function watchDiscoveryCheckpointPolicy(qc:QueryClient,owner:string,clear=async(uid:string)=>{
  if(typeof indexedDB!=='undefined')await (await import('@/lib/semantic/discovery-checkpoint-store')).clearDiscoveryCheckpoint(uid);
}):()=>void{
  const keys=[policyKey(owner),filterKey(owner),['intelligence',owner],['intelligence-device',owner]];
  const previous=keys.map(key=>{const s=qc.getQueryState(key);return s?{data:s.data,status:s.status}:null;});
  return qc.getQueryCache().subscribe(event=>{
    if(event.type!=='updated'&&event.type!=='removed')return;
    const key=event.query.queryKey;
    const i=keys.findIndex(k=>key.length===k.length&&k.every((part,j)=>part===key[j]));
    if(i<0)return;
    const s=event.type==='removed'?null:event.query.state;
    const next=s?{data:s.data,status:s.status}:null,prior=previous[i];
    previous[i]=next;
    const changed=!!prior&&(prior.data!==next?.data||(prior.status!==next?.status&&(next?.status==='error'||next===null)));
    if(!changed)return;
    retireDiscoveryJournal(qc,owner);
    if(!memoryOnlyDiscoveryWithdrawal(qc,owner))void clear(owner).catch(()=>undefined);
  });
}
