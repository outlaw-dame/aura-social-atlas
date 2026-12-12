/** Internal receipt redemption adapter. Never a route or positive access
 * grant. The caller must hold the original ownerPersonalRead dispatch;
 * receipt HMAC/scope verification precedes catalog or native reads. */
import {currentOwnerReadDispatch} from './owner-read-dispatch.server';
import {ownerJournalKey,ownerJournalKeyMatches,scopeForOwnerJournal} from './ingestion-owner-journal-runtime.server';
import {verifyOwnerJournalReceipt,projectFollowedOwnerJournal,type OwnerJournalResponse} from './ingestion-owner-journal.server';
import {followedSourceSlots} from './ingestion-followed-source-slots.server';
import {revalidateFollowedSources} from './ingestion-followed-authority.server';
import {ingestionRelayCatalogEnabled,ingestionFollowedBatchEnabled,readIngestionRelayCatalog,validateRelayCatalog,type RelayCatalog} from './ingestion-snapshot.server';
import {readIndexedMembership} from './ingestion-index-membership.server';
import {canonicalDiscoverySelection,discoverySelectionKey} from './ingestion-discovery-selection';
import {FOLLOWED_WINDOW_SOURCES} from './ingestion-followed-window.server';
import type {FollowedJournalBatchResponse} from './ingestion-journal-batch';
import type {OwnerConnection} from './fedizen-owner-batch-witness.server';
import type {DiscoveryOwnerPolicy} from './discovery-owner-policy.server';
type Config=Parameters<typeof followedSourceSlots>[0];
type NativeRead=Parameters<typeof revalidateFollowedSources>[4];
const reset:OwnerJournalResponse={state:'reset'};
type Dependencies={catalog:typeof readIngestionRelayCatalog;membership:typeof readIndexedMembership;now:()=>number};
type FollowedProof=Extract<NonNullable<ReturnType<typeof verifyOwnerJournalReceipt>>,{v:3}>;
/** Verify the complete receipt envelope before native work. Separate proofs
 * retain separate expiries; no caller-provided identities or source slots.
 * The union of sources cannot exceed the existing single-window budget. */
export function inspectFollowedReceipts(key:Uint8Array,receipts:unknown,now=Date.now()):FollowedProof[]|null{
  if(!Array.isArray(receipts)||receipts.length<1||receipts.length>2||new Set(receipts).size!==receipts.length)return null;
  const proofs:FollowedProof[]=[],ids=new Set<string>(),slots=new Set<number>();
  for(const receipt of receipts){
    const proof=verifyOwnerJournalReceipt(key,receipt,now);
    if(!proof||proof.v!==3||!proof.identities.length||
      (proofs.length>0&&(proof.scope!==proofs[0]!.scope||proof.revision!==proofs[0]!.revision)))return null;
    for(const id of proof.identities){if(ids.has(id))return null;ids.add(id);}
    for(const slot of proof.sourceSlots)slots.add(slot);
    proofs.push(proof);
  }
  return slots.size<=FOLLOWED_WINDOW_SOURCES?proofs:null;
}
const batchReset:FollowedJournalBatchResponse={state:'reset'};
/** One coherent catalog, one targeted native confirmation, independently
 * projected receipts. At most six signed identities/three source slots,
 * at most six existing three-key membership RPCs. No hydration or additions. */
export async function prepareFollowedReceiptBatch(key:Uint8Array,receipts:readonly string[],scope:string,config:Config,digest:string,evidence:DiscoveryOwnerPolicy,read:NativeRead,deps:Dependencies={catalog:readIngestionRelayCatalog,membership:readIndexedMembership,now:Date.now},requireChanged=false){
  const proofs=inspectFollowedReceipts(key,receipts,deps.now());
  if(!proofs||proofs.some(p=>p.scope!==scope)||!evidence.isCurrent()||evidence.policy.domainCoverage!=='complete')return null;
  const capturedReceipts=[...receipts],minExpiry=Math.min(...proofs.map(p=>p.expiresAt)),maxExpiry=Math.max(...proofs.map(p=>p.expiresAt));
  const current=()=>evidence.isCurrent()&&minExpiry>deps.now();
  try{
    if(config.subscriptions.size<1||config.subscriptions.size>128)return null;
    const captured={owner:config.owner,handle:config.handle,subscriptions:new Set(config.subscriptions)};
    const mapping=await followedSourceSlots(captured,digest);
    if(!mapping||!current())return null;
    const signedSlots=[...new Set(proofs.flatMap(p=>p.sourceSlots))],entries=signedSlots.map(slot=>mapping.resolve(slot));
    if(entries.some(x=>!x))return null;
    const requested=entries.map(x=>x!);
    const catalog=validateRelayCatalog(await deps.catalog(digest,captured.subscriptions),captured.subscriptions,deps.now());
    if(!catalog||!current()||catalog.expiresAt<maxExpiry||(requireChanged&&catalog.revision===proofs[0]!.revision))return null;
    const live=()=>current()&&catalog.expiresAt>deps.now();
    const allowed=await revalidateFollowedSources(catalog,captured.subscriptions,requested.map(x=>x.selection),evidence.policy,read,live,deps.now);
    if(!allowed||!live())return null;
    const keys=new Set(allowed.map(discoverySelectionKey)),confirmed=new Set(requested.filter(x=>keys.has(discoverySelectionKey(x.selection))).map(x=>x.slot));
    const windows:Exclude<OwnerJournalResponse,{state:'reset'}>[]=[];
    for(let i=0;i<proofs.length;i++){
      const signed=[...new Set(proofs[i]!.sourceSlots)];
      const result=await projectFollowedOwnerJournal(key,capturedReceipts[i]!,scope,live,async slots=>{
        if(!live()||slots.length!==signed.length||slots.some((slot,j)=>slot!==signed[j]))return null;
        return slots.filter(slot=>confirmed.has(slot));
      },async(slot,ids)=>{
        if(!live()||!confirmed.has(slot))return null;
        const source=requested.find(x=>x.slot===slot);if(!source)return null;
        const membership=await deps.membership(digest,ids,{relay:source.actor});
        return membership?.revision===catalog.revision&&live()?membership:null;
      },deps.now);
      if(result.state==='reset'||result.revision!==catalog.revision||!live())return null;
      windows.push(result);
    }
    const sameTarget=(a:RelayCatalog,b:RelayCatalog)=>{
      const before=new Map(a.relays.map(y=>[y.actor,y.nativeId])),after=new Map(b.relays.map(y=>[y.actor,y.nativeId]));
      return requested.every(x=>before.has(x.actor)&&before.get(x.actor)===after.get(x.actor));
    };
    const stillCurrent=async()=>{
      if(!live())return false;
      const latest=validateRelayCatalog(await deps.catalog(digest,captured.subscriptions),captured.subscriptions,deps.now());
      return !!latest&&latest.revision===catalog.revision&&latest.expiresAt>=maxExpiry&&sameTarget(catalog,latest)&&live();
    };
    if(!await stillCurrent())return null;
    const result={state:'batch' as const,revision:catalog.revision,windows};
    // In-request only; the verified source set can be consumed once by the
    // new-content composer after withdrawal. It cannot expand the union.
    let used=false;
    const verification={sources:allowed.map(s=>({...s})),limited:true,revision:catalog.revision,expiresAt:catalog.expiresAt,stillCurrent,
      confirm:async(scheduled:readonly typeof allowed[number][])=>{
        if(used||!live()||!Array.isArray(scheduled)||!scheduled.length||scheduled.length>allowed.length)return null;
        const selected:typeof allowed=[],seen=new Set<string>();
        for(const raw of scheduled){
          const source=canonicalDiscoverySelection(raw);if(!source||source.kind==='recent')return null;
          const id=discoverySelectionKey(source);if(seen.has(id)||!keys.has(id))return null;seen.add(id);selected.push(source);
        }
        used=true;
        return await stillCurrent()&&live()?{sources:selected,limited:true}:null;
      }};
    return {result,verification,live,stillCurrent,excluded:proofs.flatMap(p=>p.identities)};
  }catch{return null;}
}

export async function redeemFollowedReceipts(key:Uint8Array,receipts:readonly string[],scope:string,config:Config,digest:string,evidence:DiscoveryOwnerPolicy,read:NativeRead,deps:Dependencies={catalog:readIngestionRelayCatalog,membership:readIndexedMembership,now:Date.now}):Promise<FollowedJournalBatchResponse>{
  const prepared=await prepareFollowedReceiptBatch(key,receipts,scope,config,digest,evidence,read,deps);
  return prepared?.result??batchReset;
}
/** The existing one-receipt path uses the same bounded orchestration. */
export async function redeemFollowedReceipt(key:Uint8Array,receipt:string,scope:string,config:Config,digest:string,evidence:DiscoveryOwnerPolicy,read:NativeRead,deps:Dependencies={catalog:readIngestionRelayCatalog,membership:readIndexedMembership,now:Date.now}):Promise<OwnerJournalResponse>{
  const result=await redeemFollowedReceipts(key,[receipt],scope,config,digest,evidence,read,deps);
  return result.state==='batch'?result.windows[0]??reset:reset;
}
/** No native work outside the exact captured owner scope, and no separate
 * service bearer or cached positive decision. Outer ownerPersonalRead
 * still performs its SQL witness postflight before returning anything. */
export async function redeemViewerFollowedReceipt(receipt:string,owner:string,session:unknown,grant:OwnerConnection,config:Config,digest:string,evidence:DiscoveryOwnerPolicy):Promise<OwnerJournalResponse>{
  const scope=currentOwnerReadDispatch(),key=ownerJournalKey();
  if(!scope?.active()||!key||!ingestionRelayCatalogEnabled()||scope.cachePartition!==JSON.stringify([owner,grant.cache_generation??null])||config.owner===owner)return reset;
  const proof=verifyOwnerJournalReceipt(key,receipt);
  if(!proof||proof.v!==3||!proof.identities.length)return reset;
  // Capture the original bearer and generation, not a mutable grant object
  // shared with a later asynchronous request.
  const original={access_token:grant.access_token,cache_generation:grant.cache_generation};
  const {accountKey}=await import('./fedizen-rate-limit');
  if(await accountKey(original.access_token)!==scope.account)return reset;
  const current=()=>scope.active()&&currentOwnerReadDispatch()===scope&&grant.access_token===original.access_token&&grant.cache_generation===original.cache_generation&&ownerJournalKeyMatches(key)&&ingestionRelayCatalogEnabled()&&evidence.isCurrent();
  if(!current()||evidence.policy.domainCoverage!=='complete')return reset;
  const signedScope=await scopeForOwnerJournal(key,owner,session,original,digest,evidence.policy,'index-followed');
  if(!signedScope||signedScope!==proof.scope||!current())return reset;
  const {fedizenGet}=await import('./fedizen.server');
  return redeemFollowedReceipt(key,receipt,signedScope,config,digest,{policy:evidence.policy,isCurrent:current},path=>fedizenGet(original.access_token,path,{freshProvider:true,background:true}));
}

/** Batch route only. The captured key and original grant are checked again
 * inside the same owner dispatch before any targeted native confirmation. */
export async function redeemViewerFollowedReceipts(receipts:readonly string[],owner:string,session:unknown,grant:OwnerConnection,config:Config,digest:string,evidence:DiscoveryOwnerPolicy):Promise<FollowedJournalBatchResponse>{
  const dispatch=currentOwnerReadDispatch(),key=ownerJournalKey();
  if(!dispatch?.active()||!key||!ingestionFollowedBatchEnabled()||dispatch.cachePartition!==JSON.stringify([owner,grant.cache_generation??null])||config.owner===owner)return batchReset;
  const proofs=inspectFollowedReceipts(key,receipts);
  if(!proofs||proofs.length!==2)return batchReset;
  const captured=[...receipts],original={access_token:grant.access_token,cache_generation:grant.cache_generation};
  const {accountKey}=await import('./fedizen-rate-limit');
  if(await accountKey(original.access_token)!==dispatch.account)return batchReset;
  const current=()=>dispatch.active()&&currentOwnerReadDispatch()===dispatch&&grant.access_token===original.access_token&&grant.cache_generation===original.cache_generation&&ownerJournalKeyMatches(key)&&ingestionFollowedBatchEnabled()&&evidence.isCurrent()&&proofs.every(p=>p.expiresAt>Date.now());
  if(!current()||evidence.policy.domainCoverage!=='complete')return batchReset;
  const scope=await scopeForOwnerJournal(key,owner,session,original,digest,evidence.policy,'index-followed');
  if(!scope||scope!==proofs[0]!.scope||!current())return batchReset;
  const {fedizenGet}=await import('./fedizen.server');
  return redeemFollowedReceipts(key,captured,scope,config,digest,{policy:evidence.policy,isCurrent:current},path=>fedizenGet(original.access_token,path,{freshProvider:true,background:true}));
}
