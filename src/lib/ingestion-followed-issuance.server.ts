/** Internal followed-only receipt issuance. Optional metadata, never an
 * authority to hydrate or display content. Only the exact pre-hydration
 * plan, one confirmed source per identity, can contribute signed proof. */
import {bindVerifiedEntries,exactCandidate,ownerJournalKey,scopeForOwnerJournal,ownerJournalKeyMatches} from './ingestion-owner-journal-runtime.server';
import {mintFollowedOwnerJournalReceipt,verifyOwnerJournalReceipt,OWNER_JOURNAL_RECEIPT_MS,type ProvenFollowedIdentity} from './ingestion-owner-journal.server';
import {followedSourceSlots} from './ingestion-followed-source-slots.server';
import {followedRelayPolicy} from './ingestion-followed-authority.server';
import {eligibleIngestionHints,MAX_NEW_HYDRATIONS} from './ingestion-hydration.server';
import {indexedIdentity,readIndexedMembership,validateIndexedMembership,type IndexedMembership} from './ingestion-index-membership.server';
import {ingestionRelayCatalogEnabled,readIngestionRelayCatalog,validateRelayCatalog} from './ingestion-snapshot.server';
import {matchesCurrentDiscoverySelection} from './ingestion-selection.server';
import type {FollowedIngestionWindow} from './ingestion-followed-window.server';
import type {IngestionSpotlightResult} from './ingestion-spotlight';
import type {DiscoveryOwnerPolicy} from './discovery-owner-policy.server';
type Config=Parameters<typeof followedSourceSlots>[0];
type Grant=Parameters<typeof scopeForOwnerJournal>[3];
type Slot=NonNullable<ReturnType<NonNullable<Awaited<ReturnType<typeof followedSourceSlots>>>['resolve']>>;
type Group={slot:Slot;nativeId:string;keys:string[];members:IndexedMembership[]};
type Capture={key:Uint8Array;scope:string;config:string;revision:string;expiresAt:number;subscriptions:ReadonlySet<string>;groups:Group[]};
type Deps={key:typeof ownerJournalKey;keyCurrent:(key:Uint8Array)=>boolean;enabled:()=>boolean;catalog:typeof readIngestionRelayCatalog;read:typeof readIndexedMembership;scope:typeof scopeForOwnerJournal;now:()=>number};
const defaults:Deps={key:ownerJournalKey,keyCurrent:ownerJournalKeyMatches,enabled:ingestionRelayCatalogEnabled,catalog:readIngestionRelayCatalog,read:readIndexedMembership,scope:scopeForOwnerJournal,now:Date.now};
export type FollowedIssueContext={config:Config;owner:string;session:unknown;grant:Grant;revision:string;expiresAt:number};
/** At most three grouped reads, each containing only planned identities.
 * Pick a canonical contributing source BEFORE native content is available;
 * never switch to another source on mismatch or lost membership. */
export async function captureFollowedOwnerJournal(context:FollowedIssueContext,digest:string,window:FollowedIngestionWindow,evidence:DiscoveryOwnerPolicy,deps:Deps=defaults):Promise<Capture|null>{
  try{
    const key=deps.key(),deadline=context.expiresAt,revision=context.revision;
    const current=()=>deps.enabled()&&evidence.isCurrent()&&evidence.policy.domainCoverage==='complete'&&Number.isSafeInteger(deadline)&&deadline>deps.now()&&!!key&&deps.keyCurrent(key);
    if(!key||!current()||context.config.subscriptions.size<1||context.config.subscriptions.size>128||window.members.length>60)return null;
    const config={...context.config,subscriptions:new Set(context.config.subscriptions)};
    const planned=eligibleIngestionHints(window.members.map(m=>m.candidate),evidence).slice(0,MAX_NEW_HYDRATIONS);
    if(!planned.length)return null;
    const [mapping,scope,catalogRaw]=await Promise.all([followedSourceSlots(config,digest),deps.scope(key,context.owner,context.session,context.grant,digest,evidence.policy,'index-followed'),deps.catalog(digest,config.subscriptions)]);
    const catalog=validateRelayCatalog(catalogRaw,config.subscriptions,deps.now());
    if(!mapping||!scope||!catalog||catalog.revision!==revision||!current())return null;
    const nativeIds=new Map(catalog.relays.map(r=>[r.actor,r])),permits=followedRelayPolicy(evidence.policy);
    const groups=new Map<number,Group>(),byUri=new Map(window.members.map(m=>[m.candidate.objectId,m]));
    for(const candidate of planned){
      const member=byUri.get(candidate.objectId);if(!member||member.sources.length>3)return null;
      const slots=member.sources.map(s=>mapping.slotFor(s));
      if(slots.some(s=>s===null)||new Set(slots).size!==slots.length)return null;
      const sorted=slots.filter((s):s is number=>s!==null).sort((a,b)=>a-b);
      const slot=sorted.length?mapping.resolve(sorted[0]):null;
      if(!slot)continue;
      const identity=nativeIds.get(slot.actor);
      if(!identity||!permits(slot.selection,identity))continue;
      const group=groups.get(slot.slot)??{slot,nativeId:identity.nativeId,keys:[],members:[]};
      group.keys.push(indexedIdentity(candidate.objectId));groups.set(slot.slot,group);
    }
    if(!groups.size)return null;
    let expiresAt=Math.min(catalog.expiresAt,deadline);
    const candidates=new Map(planned.map(p=>[indexedIdentity(p.objectId),p]));
    const entries=[...groups.values()];
    for(const group of entries){
      if(!current())return null;
      const raw=await deps.read(digest,group.keys,{relay:group.slot.actor});
      const membership=validateIndexedMembership(raw,group.keys,deps.now());
      if(!membership||membership.revision!==catalog.revision||!current())return null;
      expiresAt=Math.min(expiresAt,membership.expiresAt);
      group.members=membership.members.filter(m=>{const candidate=candidates.get(m.identity);return !!candidate&&exactCandidate(candidate,m.candidate);});
    }
    return expiresAt>deps.now()&&entries.some(g=>g.members.length)&&current()?{key,scope,config:digest,revision:catalog.revision,expiresAt,subscriptions:config.subscriptions,groups:entries}:null;
  }catch{return null;}
}
/** Recheck exact grouped membership and the catalog after native hydration.
 * A newer revision never becomes evidence for previously fetched rows.
 * Ordinary results retain their prior authorization path on proof failure. */
export async function completeFollowedOwnerJournal(capture:Capture|null,ordinary:IngestionSpotlightResult,rows:readonly Record<string,unknown>[],evidence:DiscoveryOwnerPolicy,deps:Deps=defaults):Promise<IngestionSpotlightResult>{
  try{
    if(!capture||ordinary.moderation!==true||ordinary.sourceUnavailable||ordinary.sync||!ordinary.items.length||rows.length>MAX_NEW_HYDRATIONS)return ordinary;
    const current=()=>deps.enabled()&&deps.keyCurrent(capture.key)&&evidence.isCurrent()&&evidence.policy.domainCoverage==='complete'&&capture.expiresAt>deps.now();
    if(!current())return ordinary;
    let expiresAt=capture.expiresAt;
    const proven=new Map<string,ProvenFollowedIdentity>(),candidates:IndexedMembership['candidate'][]=[];
    for(const group of capture.groups){
      if(!current())return ordinary;
      const membership=validateIndexedMembership(await deps.read(capture.config,group.keys,{relay:group.slot.actor}),group.keys,deps.now());
      if(!membership||membership.revision!==capture.revision||!current())return ordinary;
      expiresAt=Math.min(expiresAt,membership.expiresAt);
      const prior=new Map(group.members.map(m=>[m.identity,m]));
      for(const m of membership.members){
        const old=prior.get(m.identity);
        if(!old||old.continuity!==m.continuity||!exactCandidate(old.candidate,m.candidate))continue;
        if(!rows.some(row=>row.uri===m.candidate.objectId&&row.id===m.candidate.statusId&&matchesCurrentDiscoverySelection(row,group.slot.selection)))continue;
        if(proven.has(m.identity))return ordinary;
        proven.set(m.identity,{identity:m.identity,continuity:m.continuity,sourceSlot:group.slot.slot});candidates.push(m.candidate);
      }
    }
    if(!proven.size||!current())return ordinary;
    const catalog=validateRelayCatalog(await deps.catalog(capture.config,capture.subscriptions),capture.subscriptions,deps.now());
    if(!catalog||catalog.revision!==capture.revision||!current())return ordinary;
    const ids=new Map(catalog.relays.map(r=>[r.actor,r])),permits=followedRelayPolicy(evidence.policy);
    for(const group of capture.groups){
      const identity=ids.get(group.slot.actor);
      if(!identity||identity.nativeId!==group.nativeId||!permits(group.slot.selection,identity))return ordinary;
    }
    const {items,identities}=bindVerifiedEntries(ordinary,rows,candidates,evidence.policy);
    const now=deps.now();expiresAt=Math.min(expiresAt,catalog.expiresAt,now+OWNER_JOURNAL_RECEIPT_MS);
    const receipt=mintFollowedOwnerJournalReceipt(capture.key,capture.scope,capture.revision,identities.map(id=>proven.get(id)!),expiresAt,now);
    return receipt&&current()?{...ordinary,items,sync:{scope:capture.scope,revision:capture.revision,expiresAt,receipt}}:ordinary;
  }catch{return ordinary;}
}

/** Last synchronous metadata check after the owner SQL postflight. Receipt
 * expiry/key retirement must not leave identity hashes behind. The ordinary
 * response has its own authorization fence, independent of this proof. */
export function finalizeFollowedReceipt(result:IngestionSpotlightResult,key:Uint8Array|null=ownerJournalKey(),now=Date.now()):IngestionSpotlightResult{
  const sync=result.sync;
  if(!sync&&!result.items.some(x=>x.identityHash!==undefined))return result;
  const proof=key&&sync?verifyOwnerJournalReceipt(key,sync.receipt,now):null;
  if(proof?.v===3&&sync&&proof.scope===sync.scope&&proof.revision===sync.revision&&proof.expiresAt===sync.expiresAt){
    const actual=new Set(result.items.flatMap(x=>x.identityHash===undefined?[]:[x.identityHash]));
    if(actual.size===proof.identities.length&&proof.identities.every(id=>actual.has(id)))return result;
  }
  const {sync: _retired,...ordinary}=result;
  return {...ordinary,items:ordinary.items.map(({identityHash:_identity,...entry})=>entry)};
}
