/** Composition of verified follows, fair index windows and native viewer
 * hydration. The authenticated route supplies optional receipt context. */
import {openFollowedSourceVerification} from './ingestion-followed-authority.server';
import {readFollowedIngestionWindow,matchesFollowedIngestionMember,excludePriorFollowedMembers,type FollowedWindowDependencies,type FollowedPlan} from './ingestion-followed-window.server';
import {hydrateIngestionCandidates} from './ingestion-hydration.server';
import {ingestionSpotlightEntries,type IngestionSpotlightResult} from './ingestion-spotlight';
import {ingestionRelayCatalogEnabled,readIngestionIndex} from './ingestion-snapshot.server';
import {currentOwnerReadDispatch} from './owner-read-dispatch.server';
import {captureFollowedOwnerJournal,completeFollowedOwnerJournal,type FollowedIssueContext} from './ingestion-followed-issuance.server';
import {ownerJournalKeyMatches} from './ingestion-owner-journal-runtime.server';
import type {DiscoveryOwnerPolicy} from './discovery-owner-policy.server';
import type {OwnerConnection} from './fedizen-owner-batch-witness.server';
type VerifiedWindow=FollowedPlan&{revision?:string;expiresAt:number;stillCurrent:()=>Promise<boolean>;confirm:(scheduled:readonly FollowedPlan['sources'][number][])=>Promise<FollowedPlan|null>};
type NativeRead=Parameters<typeof hydrateIngestionCandidates>[3];
export type FollowedReadResult={result:IngestionSpotlightResult;knownSources:number;sampledSources:number};
/** All work is bounded and ordered: confirm only original scheduled sources,
 * read their pages, hydrate at most three current viewer rows, match each
 * exact source and finally recheck the catalog revision and policy. */
export async function composeFollowedIngestionRead(config:string,subscriptions:ReadonlySet<string>,owner:string,verification:VerifiedWindow,evidence:DiscoveryOwnerPolicy,read:NativeRead,now=Date.now,deps:Pick<FollowedWindowDependencies,'enabled'|'index'>={enabled:ingestionRelayCatalogEnabled,index:readIngestionIndex},issue?:Omit<FollowedIssueContext,'revision'|'expiresAt'>,excluded?:readonly string[]):Promise<FollowedReadResult|null>{
  const current=()=>deps.enabled()&&evidence.policy.domainCoverage==='complete'&&evidence.isCurrent()&&verification.expiresAt>now();
  if(!current())return null;
  try{
    const sampled=await readFollowedIngestionWindow(config,subscriptions,verification,owner,now(),current,{...deps,confirm:verification.confirm});
    const window=sampled&&excluded!==undefined?excludePriorFollowedMembers(sampled,excluded):sampled;
    if(!window||!current())return null;
    if(!await verification.stillCurrent()||!current())return null;
    const capture=issue&&verification.revision?await captureFollowedOwnerJournal({...issue,revision:verification.revision,expiresAt:verification.expiresAt},config,window,{policy:evidence.policy,isCurrent:current}):null;
    if(!current())return null;
    const hydrated=await hydrateIngestionCandidates(window.members.map(m=>m.candidate),[],{policy:evidence.policy,isCurrent:current},read);
    const byUri=new Map(window.members.map(m=>[m.candidate.objectId,m]));
    const rows=hydrated.rows.filter(row=>typeof row.uri==='string'&&byUri.has(row.uri)&&matchesFollowedIngestionMember(row,byUri.get(row.uri)!));
    if(!current())return null;
    const ordinary:IngestionSpotlightResult={items:ingestionSpotlightEntries(rows),moderation:true,sourceUnavailable:hydrated.unavailable,coverageLimited:window.limited||hydrated.limited||rows.length!==hydrated.rows.length};
    const result=await completeFollowedOwnerJournal(capture,ordinary,rows,{policy:evidence.policy,isCurrent:current});
    if(!current()||!await verification.stillCurrent()||!current())return null;
    // The final authority await may cross receipt expiry or key rotation.
    // Strip optional metadata rather than return a retired receipt.
    if(!current())return null;
    const published=result.sync&&(!capture||result.sync.expiresAt<=now()||!ownerJournalKeyMatches(capture.key))?ordinary:result;
    return {result:published,knownSources:window.knownSources,sampledSources:window.sampledSources};
  }catch{return null;}
}
/** Must be called under ownerPersonalRead; never use an ingestion grant for
 * viewer hydration. The current owner dispatch and original bearer stay
 * active through every step, including final catalog revalidation. */
export async function readViewerFollowedIngestion(config:string,subscriptions:ReadonlySet<string>,owner:string,grant:OwnerConnection,evidence:DiscoveryOwnerPolicy,issue?:Pick<FollowedIssueContext,'config'|'session'>):Promise<FollowedReadResult|null>{
  const scope=currentOwnerReadDispatch();
  if(!scope?.active()||!ingestionRelayCatalogEnabled()||scope.cachePartition!==JSON.stringify([owner,grant.cache_generation??null]))return null;
  const original={...grant};
  const current=()=>scope.active()&&currentOwnerReadDispatch()===scope&&grant.access_token===original.access_token&&grant.cache_generation===original.cache_generation&&evidence.isCurrent();
  if(subscriptions.size>128)return null;
  const approved=new Set(subscriptions);
  // Optional issuance context comes only from a future authenticated server
  // route. Never accept a separate viewer or grant from this argument.
  const issuance=issue&&issue.config.owner!==owner&&issue.config.subscriptions.size===approved.size&&[...approved].every(x=>issue.config.subscriptions.has(x))?{config:{...issue.config,subscriptions:approved},session:issue.session,owner,grant:original}:undefined;
  const verification=await openFollowedSourceVerification(config,approved,original,{policy:evidence.policy,isCurrent:current});
  if(!verification||!current())return null;
  const {fedizenGet}=await import('./fedizen.server');
  return composeFollowedIngestionRead(config,approved,owner,verification,{policy:evidence.policy,isCurrent:current},path=>fedizenGet(original.access_token,path,{freshProvider:true,background:true}),Date.now,undefined,issuance);
}
