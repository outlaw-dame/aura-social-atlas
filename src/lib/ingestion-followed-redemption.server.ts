/** Internal receipt redemption adapter. Never a route or positive access
 * grant. The caller must hold the original ownerPersonalRead dispatch;
 * receipt HMAC/scope verification precedes catalog or native reads. */
import {currentOwnerReadDispatch} from './owner-read-dispatch.server';
import {ownerJournalKey,ownerJournalKeyMatches,scopeForOwnerJournal} from './ingestion-owner-journal-runtime.server';
import {verifyOwnerJournalReceipt,projectFollowedOwnerJournal,type OwnerJournalResponse} from './ingestion-owner-journal.server';
import {followedSourceSlots} from './ingestion-followed-source-slots.server';
import {revalidateFollowedSources} from './ingestion-followed-authority.server';
import {ingestionRelayCatalogEnabled,readIngestionRelayCatalog,validateRelayCatalog,type RelayCatalog} from './ingestion-snapshot.server';
import {readIndexedMembership} from './ingestion-index-membership.server';
import {discoverySelectionKey} from './ingestion-discovery-selection';
import type {OwnerConnection} from './fedizen-owner-batch-witness.server';
import type {DiscoveryOwnerPolicy} from './discovery-owner-policy.server';
type Config=Parameters<typeof followedSourceSlots>[0];
type NativeRead=Parameters<typeof revalidateFollowedSources>[4];
const reset:OwnerJournalResponse={state:'reset'};
type Dependencies={catalog:typeof readIngestionRelayCatalog;membership:typeof readIndexedMembership;now:()=>number};
/** Pure bounded orchestration for tests and the live owner adapter. Scope
 * must be freshly derived by the caller, not provided by a browser.
 * Catalog capture and all membership groups must share one revision; the
 * final live catalog check cannot turn stale proof into a new revision. */
export async function redeemFollowedReceipt(key:Uint8Array,receipt:string,scope:string,config:Config,digest:string,evidence:DiscoveryOwnerPolicy,read:NativeRead,deps:Dependencies={catalog:readIngestionRelayCatalog,membership:readIndexedMembership,now:Date.now}):Promise<OwnerJournalResponse>{
  const proof=verifyOwnerJournalReceipt(key,receipt,deps.now());
  if(!proof||proof.v!==3||proof.scope!==scope||!proof.identities.length||!evidence.isCurrent()||evidence.policy.domainCoverage!=='complete')return reset;
  const current=()=>evidence.isCurrent()&&proof.expiresAt>deps.now();
  try{
    // Bound before copying; only an operator-owned canonical config may
    // enter this internal adapter.
    if(config.subscriptions.size<1||config.subscriptions.size>128)return reset;
    const captured={owner:config.owner,handle:config.handle,subscriptions:new Set(config.subscriptions)};
    const mapping=await followedSourceSlots(captured,digest);
    if(!mapping||!current())return reset;
    const signedSlots=[...new Set(proof.sourceSlots)],entries=signedSlots.map(slot=>mapping.resolve(slot));
    if(entries.some(x=>!x))return reset;
    const requested=entries.map(x=>x!);
    const catalog=validateRelayCatalog(await deps.catalog(digest,captured.subscriptions),captured.subscriptions,deps.now());
    if(!catalog||!current()||catalog.expiresAt<proof.expiresAt)return reset;
    const live=()=>current()&&catalog.expiresAt>deps.now();
    const result=await projectFollowedOwnerJournal(key,receipt,scope,live,async slots=>{
      if(slots.length!==signedSlots.length||slots.some((slot,i)=>slot!==signedSlots[i]))return null;
      const allowed=await revalidateFollowedSources(catalog,captured.subscriptions,requested.map(x=>x.selection),evidence.policy,read,live,deps.now);
      if(!allowed||!live())return null;
      const keys=new Set(allowed.map(discoverySelectionKey));
      return requested.filter(x=>keys.has(discoverySelectionKey(x.selection))).map(x=>x.slot);
    },async(slot,keys)=>{
      if(!live())return null;
      const source=requested.find(x=>x.slot===slot);if(!source)return null;
      const membership=await deps.membership(digest,keys,{relay:source.actor});
      return membership?.revision===catalog.revision&&live()?membership:null;
    },deps.now);
    if(result.state==='reset'||!live())return reset;
    const latest=validateRelayCatalog(await deps.catalog(digest,captured.subscriptions),captured.subscriptions,deps.now());
    // Equal revision is necessary but not sufficient if identity freshness
    // expired naturally; compare the exact targeted mapping as well.
    const sameTarget=(a:RelayCatalog,b:RelayCatalog)=>{
      const before=new Map(a.relays.map(y=>[y.actor,y.nativeId])),after=new Map(b.relays.map(y=>[y.actor,y.nativeId]));
      return requested.every(x=>before.has(x.actor)&&before.get(x.actor)===after.get(x.actor));
    };
    return latest&&latest.revision===catalog.revision&&latest.revision===result.revision&&latest.expiresAt>=proof.expiresAt&&sameTarget(catalog,latest)&&live()?result:reset;
  }catch{return reset;}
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
