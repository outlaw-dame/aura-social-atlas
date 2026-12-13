/** Atomic first append. A withdrawal projection is never a grant to fetch
 * new content, and a new page cannot restore a withdrawn old identity. */
import {captureIncrementReceipt,incrementReceiptCurrent,finalizeIncrementPage} from './ingestion-followed-increment.server';
import {prepareFollowedReceiptBatch} from './ingestion-followed-redemption.server';
import {composeFollowedIngestionRead} from './ingestion-followed-read.server';
import {finalizeFollowedReceipt} from './ingestion-followed-issuance.server';
import {scopeForOwnerJournal} from './ingestion-owner-journal-runtime.server';
import {verifyOwnerJournalReceipt} from './ingestion-owner-journal.server';
import {ingestionFollowedAppendEnabled} from './ingestion-snapshot.server';
import {currentOwnerReadDispatch} from './owner-read-dispatch.server';
import type {OwnerConnection} from './fedizen-owner-batch-witness.server';
import type {DiscoveryOwnerPolicy} from './discovery-owner-policy.server';
import type {FollowedAppendResponse} from './ingestion-journal-batch';
type Prior=NonNullable<ReturnType<typeof captureIncrementReceipt>>;
type Config=Parameters<typeof prepareFollowedReceiptBatch>[3];
const reset:FollowedAppendResponse={state:'reset'};
/** Synchronous postflight after the owner witness. Exact survivor proof must
 * preserve original continuity, source slot and expiry. The addition proof
 * must be disjoint from ALL original identities (including withdrawn ones). */
export function finalizeFollowedAppend(prior:Prior,result:FollowedAppendResponse,now=Date.now()):FollowedAppendResponse{
  if(result.state!=='append'||prior.proof.expiresAt<=now)return reset;
  const old=prior.proof,delta=result.withdrawal;
  const next=verifyOwnerJournalReceipt(prior.key,delta.receipt,now);
  if(delta.previous!==old.revision||delta.revision!==result.revision||delta.revision===old.revision||delta.needsRead!==true||
    !next||next.v!==3||next.scope!==old.scope||next.revision!==result.revision||next.expiresAt!==old.expiresAt||
    !Array.isArray(delta.withdraw)||new Set(delta.withdraw).size!==delta.withdraw.length||delta.withdraw.some(id=>!old.identities.includes(id)))return reset;
  const removed=new Set(delta.withdraw),survivors=old.identities.flatMap((id,i)=>removed.has(id)?[]:[{id,continuity:old.continuities[i],slot:old.sourceSlots[i]}]);
  if(!survivors.length||next.identities.length!==survivors.length||survivors.some((x,i)=>next.identities[i]!==x.id||next.continuities[i]!==x.continuity||next.sourceSlots[i]!==x.slot))return reset;
  const addition=finalizeIncrementPage(finalizeFollowedReceipt(result.addition,prior.key,now),prior,now);
  if(addition.moderation!==true||!addition.items.length||addition.sync?.revision!==result.revision||addition.sync.receipt===delta.receipt)return reset;
  return {...result,addition};
}
export async function readViewerFollowedAppend(prior:Prior,digest:string,config:Config,owner:string,session:unknown,grant:OwnerConnection,evidence:DiscoveryOwnerPolicy):Promise<FollowedAppendResponse>{
  const dispatch=currentOwnerReadDispatch();
  if(!dispatch?.active()||!ingestionFollowedAppendEnabled()||!incrementReceiptCurrent(prior)||config.owner===owner||dispatch.cachePartition!==JSON.stringify([owner,grant.cache_generation??null])||config.subscriptions.size<1||config.subscriptions.size>128)return reset;
  const original={...grant},captured={...config,subscriptions:new Set(config.subscriptions)};
  const {accountKey}=await import('./fedizen-rate-limit');
  if(await accountKey(original.access_token)!==dispatch.account)return reset;
  const current=()=>dispatch.active()&&currentOwnerReadDispatch()===dispatch&&grant.access_token===original.access_token&&grant.cache_generation===original.cache_generation&&ingestionFollowedAppendEnabled()&&incrementReceiptCurrent(prior)&&evidence.isCurrent();
  if(!current()||evidence.policy.domainCoverage!=='complete')return reset;
  const scope=await scopeForOwnerJournal(prior.key,owner,session,original,digest,evidence.policy,'index-followed');
  if(!scope||scope!==prior.proof.scope||!current())return reset;
  const {fedizenGet}=await import('./fedizen.server');
  const read:Parameters<typeof prepareFollowedReceiptBatch>[6]=path=>fedizenGet(original.access_token,path,{freshProvider:true,background:true});
  const prepared=await prepareFollowedReceiptBatch(prior.key,[prior.receipt],scope,captured,digest,{policy:evidence.policy,isCurrent:current},read,undefined,true);
  const withdrawal=prepared?.result.windows[0];
  if(!prepared||withdrawal?.state!=='delta'||!prepared.live())return reset;
  // One source confirmation, then existing <=3 hydration plan. The plan's
  // single-use confirmation only intersects the already verified source set.
  const added=await composeFollowedIngestionRead(digest,captured.subscriptions,owner,prepared.verification,{policy:evidence.policy,isCurrent:prepared.live},read,Date.now,undefined,{config:captured,session,owner,grant:original},prepared.excluded);
  if(!added||!prepared.live()||!await prepared.stillCurrent()||!prepared.live())return reset;
  return finalizeFollowedAppend(prior,{state:'append',revision:prepared.result.revision,withdrawal,addition:added.result});
}
