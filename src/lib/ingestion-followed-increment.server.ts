/** Incremental discovery is a fresh NEW-ONLY page, not a journal addition
 * or permission to retain previously displayed content. The old receipt
 * nominates no positive authority: it limits sources and excludes identities.
 * All new content passes the original viewer dispatch and hydration pipeline. */
import {verifyOwnerJournalReceipt} from './ingestion-owner-journal.server';
import {ownerJournalKey,ownerJournalKeyMatches,scopeForOwnerJournal} from './ingestion-owner-journal-runtime.server';
import {followedSourceSlots} from './ingestion-followed-source-slots.server';
import {revalidateFollowedSources,sameFollowedCatalog} from './ingestion-followed-authority.server';
import {readIngestionRelayCatalog,validateRelayCatalog,ingestionFollowedIncrementEnabled} from './ingestion-snapshot.server';
import {composeFollowedIngestionRead,type FollowedReadResult} from './ingestion-followed-read.server';
import {currentOwnerReadDispatch} from './owner-read-dispatch.server';
import type {DiscoveryOwnerPolicy} from './discovery-owner-policy.server';
import type {OwnerConnection} from './fedizen-owner-batch-witness.server';
import type {IngestionSpotlightResult} from './ingestion-spotlight';
import {canonicalDiscoverySelection,discoverySelectionKey} from './ingestion-discovery-selection';
type Config=Parameters<typeof followedSourceSlots>[0];
type NativeRead=Parameters<typeof revalidateFollowedSources>[4];
type Proof=Extract<NonNullable<ReturnType<typeof verifyOwnerJournalReceipt>>,{v:3}>;
type Prior={key:Uint8Array;receipt:string;proof:Proof};
type Deps={catalog:typeof readIngestionRelayCatalog;now:()=>number};
const empty:IngestionSpotlightResult={items:[],moderation:null,coverageLimited:true};
export function captureIncrementReceipt(receipt:unknown):Prior|null{
  const key=ownerJournalKey(),proof=key&&verifyOwnerJournalReceipt(key,receipt);
  return key&&proof&&proof.v===3&&proof.identities.length&&typeof receipt==='string'?{key,receipt,proof}:null;
}
export function incrementReceiptCurrent(prior:Prior):boolean{
  return ownerJournalKeyMatches(prior.key)&&prior.proof.expiresAt>Date.now();
}
/** Resolve only signed source slots after HMAC/scope validation. No provider
 * work on same revision/replay, malformed receipt or changed config. */
export async function openFollowedIncrement(key:Uint8Array,receipt:string,scope:string,config:Config,digest:string,evidence:DiscoveryOwnerPolicy,read:NativeRead,deps:Deps={catalog:readIngestionRelayCatalog,now:Date.now}){
  const proof=verifyOwnerJournalReceipt(key,receipt,deps.now());
  if(!proof||proof.v!==3||proof.scope!==scope||!proof.identities.length||!evidence.isCurrent()||evidence.policy.domainCoverage!=='complete')return null;
  const current=()=>evidence.isCurrent()&&proof.expiresAt>deps.now();
  try{
    if(config.subscriptions.size<1||config.subscriptions.size>128)return null;
    const captured={...config,subscriptions:new Set(config.subscriptions)};
    const mapping=await followedSourceSlots(captured,digest);
    if(!mapping||!current())return null;
    const entries=[...new Set(proof.sourceSlots)].map(slot=>mapping.resolve(slot));
    if(entries.some(x=>!x))return null;
    const sources=entries.map(x=>x!.selection);
    const catalog=validateRelayCatalog(await deps.catalog(digest,captured.subscriptions),captured.subscriptions,deps.now());
    if(!catalog||catalog.revision===proof.revision||!current())return null;
    const live=()=>current()&&catalog.expiresAt>deps.now();
    const stillCurrent=async()=>{
      if(!live())return false;
      const latest=validateRelayCatalog(await deps.catalog(digest,captured.subscriptions),captured.subscriptions,deps.now());
      return !!latest&&sameFollowedCatalog(catalog,latest)&&latest.expiresAt>=catalog.expiresAt&&live();
    };
    const allowed=new Set(sources.map(discoverySelectionKey));
    let used=false;
    const verification={sources:sources.map(x=>({...x})),limited:true,revision:catalog.revision,expiresAt:catalog.expiresAt,stillCurrent,
      confirm:async(scheduled:readonly typeof sources[number][])=>{
        if(used||!live()||!Array.isArray(scheduled)||!scheduled.length||scheduled.length>sources.length)return null;
        const selected:typeof sources=[],seen=new Set<string>();
        for(const raw of scheduled){
          const source=canonicalDiscoverySelection(raw);if(!source||source.kind==='recent')return null;
          const key=discoverySelectionKey(source);if(seen.has(key)||!allowed.has(key))return null;
          seen.add(key);selected.push(source);
        }
        used=true;
        if(!await stillCurrent())return null;
        const confirmed=await revalidateFollowedSources(catalog,captured.subscriptions,selected,evidence.policy,read,live,deps.now);
        return confirmed&&live()?{sources:confirmed,limited:true}:null;
      }};
    return {verification,excluded:[...proof.identities],current:live};
  }catch{return null;}
}
/** Caller holds ownerPersonalRead and performs its final SQL witness. */
export async function readViewerFollowedIncrement(prior:Prior,digest:string,config:Config,owner:string,session:unknown,grant:OwnerConnection,evidence:DiscoveryOwnerPolicy):Promise<FollowedReadResult|null>{
  const dispatch=currentOwnerReadDispatch();
  if(!dispatch?.active()||!ingestionFollowedIncrementEnabled()||!incrementReceiptCurrent(prior)||config.owner===owner||dispatch.cachePartition!==JSON.stringify([owner,grant.cache_generation??null]))return null;
  if(config.subscriptions.size<1||config.subscriptions.size>128)return null;
  const original={...grant},captured={...config,subscriptions:new Set(config.subscriptions)};
  const {accountKey}=await import('./fedizen-rate-limit');
  if(await accountKey(original.access_token)!==dispatch.account)return null;
  const current=()=>dispatch.active()&&currentOwnerReadDispatch()===dispatch&&grant.access_token===original.access_token&&grant.cache_generation===original.cache_generation&&ingestionFollowedIncrementEnabled()&&incrementReceiptCurrent(prior)&&evidence.isCurrent();
  if(!current()||evidence.policy.domainCoverage!=='complete')return null;
  const scope=await scopeForOwnerJournal(prior.key,owner,session,original,digest,evidence.policy,'index-followed');
  if(!scope||scope!==prior.proof.scope||!current())return null;
  const {fedizenGet}=await import('./fedizen.server');
  const read:NativeRead=path=>fedizenGet(original.access_token,path,{freshProvider:true,background:true});
  const plan=await openFollowedIncrement(prior.key,prior.receipt,scope,captured,digest,{policy:evidence.policy,isCurrent:current},read);
  if(!plan||!plan.current())return null;
  const result=await composeFollowedIngestionRead(digest,captured.subscriptions,owner,plan.verification,{policy:evidence.policy,isCurrent:plan.current},read,Date.now,undefined,{config:captured,session,owner,grant:original},plan.excluded);
  return result&&plan.current()?result:null;
}
/** After the ordinary receipt finalizer, a nonempty new-only page requires
 * new revision-bound metadata. Unbound entries are never incremental adds. */
export function finalizeIncrementPage(result:IngestionSpotlightResult,prior:Prior,now=Date.now()):IngestionSpotlightResult{
  if(prior.proof.expiresAt<=now||result.moderation!==true||result.sourceUnavailable)return empty;
  if(!result.items.length)return {...empty,moderation:true};
  const sync=result.sync,next=sync&&verifyOwnerJournalReceipt(prior.key,sync.receipt,now);
  if(!sync||!next||next.v!==3||next.scope!==prior.proof.scope||next.scope!==sync.scope||next.revision!==sync.revision||next.revision===prior.proof.revision||next.expiresAt!==sync.expiresAt||!next.identities.length)return empty;
  const excluded=new Set(prior.proof.identities),allowed=new Set(next.identities),priorSlots=new Set(prior.proof.sourceSlots);
  if(next.identities.some(x=>excluded.has(x))||next.sourceSlots.some(x=>!priorSlots.has(x)))return empty;
  const items=result.items.filter(x=>x.identityHash!==undefined);
  if(items.some(x=>!allowed.has(x.identityHash!))||new Set(items.map(x=>x.identityHash)).size!==allowed.size)return empty;
  return {...result,items,coverageLimited:true};
}
