import {timingSafeEqual} from 'node:crypto';
import {ingestionJournalEnabled,readCommittedIngestionRevision} from './ingestion-live-revision.server';
import {atomicBlocklistEnabled} from './atlas-blocklist-snapshot.server';
import {grantSha256} from './fedizen-rate-limit';
import {ownerJournalScope,mintOwnerJournalReceipt,mintIndexedOwnerJournalReceipt,OWNER_JOURNAL_RECEIPT_MS,type OwnerJournalMode} from './ingestion-owner-journal.server';
import {readVersionedIngestionSnapshot,ingestionIndexJournalEnabled,type VersionedIngestionSnapshot} from './ingestion-snapshot.server';
import {indexedIdentity,readIndexedMembership,validateIndexedMembership,type IndexedMembershipEvidence,type ProvenIndexIdentity} from './ingestion-index-membership.server';
import type {IngestionCandidate} from './ingestion-candidates';
import {canonicalDiscoverySelection,discoverySelectionRelay,type DiscoverySelection} from './ingestion-discovery-selection';
import {matchesCurrentDiscoverySelection} from './ingestion-selection.server';
import type {IngestionSpotlightResult} from './ingestion-spotlight';
import {compileDiscoveryModeration,type SpotlightModeration} from './spotlight-curation';
import {verifiedRelayActionTarget} from './relay-action-target';
/** Explicit shared server-only key for the narrow withdrawal receipt.
 * Not a provider credential; do not derive it from a user's grant or log it.
 * Missing/rotated key disables old receipts without affecting normal reads. */
export function ownerJournalKey():Uint8Array|null{
  if(!ingestionJournalEnabled()||!atomicBlocklistEnabled()||process.env.ATLAS_INGESTION_SPOTLIGHT!=='verified'||process.env.ATLAS_INGESTION_OWNER_JOURNAL!=='verified')return null;
  const value=process.env.ATLAS_INGESTION_OWNER_JOURNAL_SECRET;
  return typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)?Buffer.from(value,'hex'):null;
}
export async function scopeForOwnerJournal(key:Uint8Array,owner:string,session:unknown,grant:{access_token:string;cache_generation?:string|null},config:string,policy:SpotlightModeration,mode:OwnerJournalMode='rolling',selection?:DiscoverySelection){
  if(!grant.cache_generation||!grant.access_token)return null;
  return ownerJournalScope(key,{owner,session,generation:grant.cache_generation,grantHash:await grantSha256(grant.access_token),config,policy,mode,selection});
}
/** Keep ordinary indexed results intact. Mint proof only for an exact native
 * row also present in the versioned rolling membership. A receipt cannot
 * assert index-wide coverage or authorize a new post. Local filters still
 * run independently before any checkpoint identity may be persisted. */
export function bindOwnerJournalReceipt(key:Uint8Array,scope:string,ordinary:IngestionSpotlightResult,rows:readonly Record<string,unknown>[],snapshot:VersionedIngestionSnapshot,policy:SpotlightModeration,now=Date.now()):IngestionSpotlightResult{
  if(ordinary.moderation!==true||ordinary.sourceUnavailable||ordinary.sync||rows.length>3||snapshot.expiresAt<=now||policy.domainCoverage!=='complete')return ordinary;
  const {items,identities}=bindVerifiedEntries(ordinary,rows,snapshot.candidates,policy);
  const expiresAt=Math.min(snapshot.expiresAt,now+OWNER_JOURNAL_RECEIPT_MS);
  const receipt=mintOwnerJournalReceipt(key,scope,snapshot.revision,identities,expiresAt,now);
  return receipt?{...ordinary,items,sync:{scope,revision:snapshot.revision,expiresAt,receipt}}:ordinary;
}
/** Exact native row and source checks shared by rolling and indexed issue.
 * Duplicate native IDs are ambiguous even if one row has no membership. */
export function bindVerifiedEntries(ordinary:IngestionSpotlightResult,rows:readonly Record<string,unknown>[],candidates:readonly IngestionCandidate[],policy:SpotlightModeration){
  const byUri=new Map(candidates.map(c=>[c.objectId,c]));
  const counts=new Map<string,number>();
  for(const row of rows)if(typeof row.id==='string')counts.set(row.id,(counts.get(row.id)??0)+1);
  const byStatus=new Map<string,string>();
  for(const row of rows){
    if(typeof row.uri!=='string'||typeof row.id!=='string')continue;
    const candidate=byUri.get(row.uri);
    if(!candidate||candidate.statusId!==row.id||!verifiedRelayActionTarget([row],candidate,policy))continue;
    if(counts.get(row.id)!==1)continue;
    byStatus.set(row.id,indexedIdentity(row.uri));
  }
  const allowed=compileDiscoveryModeration(policy);
  const ids=new Set<string>();
  const items=ordinary.items.map(entry=>{
    const id=entry.subject.statusId;
    const identityHash=id&&allowed.allowsItem(entry.item)?byStatus.get(id):undefined;
    if(!identityHash)return entry;
    ids.add(identityHash);return {...entry,identityHash};
  });
  return {items,identities:[...ids]};
}

type RollingJournalCapture={key:Uint8Array;config:string;scope:string;snapshot:VersionedIngestionSnapshot};
type RollingCaptureDeps={
  key:()=>Uint8Array|null;
  snapshot:(config:string)=>Promise<VersionedIngestionSnapshot|null>;
  scope:typeof scopeForOwnerJournal;
};
const sameKey=(key:Uint8Array,current:Uint8Array|null)=>!!current&&current.length===key.length&&timingSafeEqual(key,current);
export const ownerJournalKeyMatches=(key:Uint8Array)=>sameKey(key,ownerJournalKey());
/** Capture the exact versioned membership BEFORE native hydration. An
 * optional metadata failure cannot deny ordinary authorized discovery. */
export async function captureRollingOwnerJournal(config:string,owner:string,session:unknown,grant:{access_token:string;cache_generation?:string|null},policy:SpotlightModeration,isCurrent:()=>boolean,deps:RollingCaptureDeps={key:ownerJournalKey,snapshot:readVersionedIngestionSnapshot,scope:scopeForOwnerJournal}):Promise<RollingJournalCapture|null>{
  try{
    const key=deps.key();
    if(!key||!isCurrent()||policy.domainCoverage!=='complete')return null;
    const [snapshot,scope]=await Promise.all([deps.snapshot(config),deps.scope(key,owner,session,grant,config,policy)]);
    return snapshot&&scope&&isCurrent()&&sameKey(key,deps.key())?{key,config,scope,snapshot}:null;
  }catch{return null;}
}
/** After hydration, verify the exact captured revision is still the
 * committed head. Do not bind hydrated content to a later membership.
 * Recheck policy/key before and after the bounded DB read. */
export async function completeRollingOwnerJournal(capture:RollingJournalCapture|null,ordinary:IngestionSpotlightResult,rows:readonly Record<string,unknown>[],policy:SpotlightModeration,isCurrent:()=>boolean,deps:{revision:(config:string)=>Promise<string|null>;key:()=>Uint8Array|null;now:()=>number}={revision:readCommittedIngestionRevision,key:ownerJournalKey,now:Date.now}):Promise<IngestionSpotlightResult>{
  try{
    if(!capture||ordinary.moderation!==true||ordinary.sourceUnavailable||!ordinary.items.length||!isCurrent()||
      capture.snapshot.expiresAt<=deps.now()||!sameKey(capture.key,deps.key()))return ordinary;
    const revision=await deps.revision(capture.config);
    if(revision!==capture.snapshot.revision||!isCurrent()||!sameKey(capture.key,deps.key()))return ordinary;
    return bindOwnerJournalReceipt(capture.key,capture.scope,ordinary,rows,capture.snapshot,policy,deps.now());
  }catch{return ordinary;}
}

type IndexedCapture={key:Uint8Array;config:string;scope:string;keys:string[];evidence:IndexedMembershipEvidence;selection:DiscoverySelection};
type IndexedDeps={key:()=>Uint8Array|null;enabled:()=>boolean;read:typeof readIndexedMembership;scope:typeof scopeForOwnerJournal;now:()=>number};
const indexedDeps:IndexedDeps={key:ownerJournalKey,enabled:ingestionIndexJournalEnabled,read:readIndexedMembership,scope:scopeForOwnerJournal,now:Date.now};
export const exactCandidate=(a:IngestionCandidate,b:IngestionCandidate)=>a.objectId===b.objectId&&a.actorId===b.actorId&&a.statusId===b.statusId&&a.handle===b.handle;
/** Capture the bounded moderated plan; selected topics bind their own
 * exact relay and HMAC scope. The route admits approved sources first. */
export async function captureIndexedOwnerJournal(config:string,owner:string,session:unknown,grant:{access_token:string;cache_generation?:string|null},
  policy:SpotlightModeration,planned:readonly IngestionCandidate[],isCurrent:()=>boolean,deps:IndexedDeps=indexedDeps,selection:DiscoverySelection={kind:'recent'}):Promise<IndexedCapture|null>{
  try{
    const key=deps.key();
    if(!deps.enabled()||!key||!isCurrent()||policy.domainCoverage!=='complete'||planned.length<1||planned.length>3)return null;
    const selected=canonicalDiscoverySelection(selection);if(!selected)return null;
    const relay=discoverySelectionRelay(selected);
    const keys=planned.map(p=>indexedIdentity(p.objectId));if(new Set(keys).size!==keys.length)return null;
    const [raw,scope]=await Promise.all([deps.read(config,keys,relay?{relay}:{}),deps.scope(key,owner,session,grant,config,policy,relay?'index-selection':'index-recent',relay?selected:undefined)]);
    const evidence=validateIndexedMembership(raw,keys,deps.now());
    if(!evidence||!scope||!isCurrent()||!deps.enabled()||!sameKey(key,deps.key()))return null;
    const candidates=new Map(planned.map(p=>[indexedIdentity(p.objectId),p]));
    const members=evidence.members.filter(m=>{const p=candidates.get(m.identity);return !!p&&exactCandidate(p,m.candidate);});
    return members.length?{key,config,scope,keys,evidence:{...evidence,members},selection:selected}:null;
  }catch{return null;}
}
/** Same committed revision and exact continuity before and after hydration.
 * Never issue proof from a newer membership or a different native object. */
export async function completeIndexedOwnerJournal(capture:IndexedCapture|null,ordinary:IngestionSpotlightResult,rows:readonly Record<string,unknown>[],
  policy:SpotlightModeration,isCurrent:()=>boolean,deps:IndexedDeps=indexedDeps):Promise<IngestionSpotlightResult>{
  try{
    if(!capture||!deps.enabled()||!sameKey(capture.key,deps.key())||!isCurrent()||ordinary.moderation!==true||ordinary.sourceUnavailable||ordinary.sync||
      !ordinary.items.length||rows.length>3||policy.domainCoverage!=='complete'||capture.evidence.expiresAt<=deps.now())return ordinary;
    const relay=discoverySelectionRelay(capture.selection);
    const raw=await deps.read(capture.config,capture.keys,relay?{relay}:{});
    const evidence=validateIndexedMembership(raw,capture.keys,deps.now());
    if(!evidence||evidence.revision!==capture.evidence.revision||!deps.enabled()||!isCurrent()||!sameKey(capture.key,deps.key()))return ordinary;
    const prior=new Map(capture.evidence.members.map(m=>[m.identity,m]));
    const members=evidence.members.filter(m=>{const old=prior.get(m.identity);return !!old&&old.continuity===m.continuity&&exactCandidate(old.candidate,m.candidate);});
    const matching=new Set(rows.filter(row=>matchesCurrentDiscoverySelection(row,capture.selection)).map(row=>row.uri));
    const {items,identities}=bindVerifiedEntries(ordinary,rows,members.filter(m=>matching.has(m.candidate.objectId)).map(m=>m.candidate),policy);
    const byId=new Map(members.map(m=>[m.identity,m.continuity]));
    const proven:ProvenIndexIdentity[]=identities.map(identity=>({identity,continuity:byId.get(identity)!}));
    const now=deps.now(),expiresAt=Math.min(capture.evidence.expiresAt,evidence.expiresAt,now+OWNER_JOURNAL_RECEIPT_MS);
    const receipt=mintIndexedOwnerJournalReceipt(capture.key,capture.scope,evidence.revision,proven,expiresAt,now);
    return receipt?{...ordinary,items,sync:{scope:capture.scope,revision:evidence.revision,expiresAt,receipt}}:ordinary;
  }catch{return ordinary;}
}
