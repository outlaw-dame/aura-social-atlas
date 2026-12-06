import {createHash,timingSafeEqual} from 'node:crypto';
import {ingestionJournalEnabled,readCommittedIngestionRevision} from './ingestion-live-revision.server';
import {atomicBlocklistEnabled} from './atlas-blocklist-snapshot.server';
import {grantSha256} from './fedizen-rate-limit';
import {ownerJournalScope,mintOwnerJournalReceipt,OWNER_JOURNAL_RECEIPT_MS} from './ingestion-owner-journal.server';
import {readVersionedIngestionSnapshot,type VersionedIngestionSnapshot} from './ingestion-snapshot.server';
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
export async function scopeForOwnerJournal(key:Uint8Array,owner:string,session:unknown,grant:{access_token:string;cache_generation?:string|null},config:string,policy:SpotlightModeration){
  if(!grant.cache_generation||!grant.access_token)return null;
  return ownerJournalScope(key,{owner,session,generation:grant.cache_generation,grantHash:await grantSha256(grant.access_token),config,policy});
}
/** Keep ordinary indexed results intact. Mint proof only for an exact native
 * row also present in the versioned rolling membership. A receipt cannot
 * assert index-wide coverage or authorize a new post. Local filters still
 * run independently before any checkpoint identity may be persisted. */
export function bindOwnerJournalReceipt(key:Uint8Array,scope:string,ordinary:IngestionSpotlightResult,rows:readonly Record<string,unknown>[],snapshot:VersionedIngestionSnapshot,policy:SpotlightModeration,now=Date.now()):IngestionSpotlightResult{
  if(ordinary.moderation!==true||ordinary.sourceUnavailable||ordinary.sync||rows.length>3||snapshot.expiresAt<=now||policy.domainCoverage!=='complete')return ordinary;
  const byUri=new Map(snapshot.candidates.map(c=>[c.objectId,c]));
  const byStatus=new Map<string,string>(),ambiguous=new Set<string>();
  for(const row of rows){
    if(typeof row.uri!=='string'||typeof row.id!=='string')continue;
    const candidate=byUri.get(row.uri);
    if(!candidate||candidate.statusId!==row.id||!verifiedRelayActionTarget([row],candidate,policy))continue;
    if(byStatus.has(row.id)){ambiguous.add(row.id);continue;}
    byStatus.set(row.id,createHash('sha256').update(row.uri,'utf8').digest('hex'));
  }
  const allowed=compileDiscoveryModeration(policy);
  const ids=new Set<string>();
  const items=ordinary.items.map(entry=>{
    const id=entry.subject.statusId;
    const identityHash=id&&!ambiguous.has(id)&&allowed.allowsItem(entry.item)?byStatus.get(id):undefined;
    if(!identityHash)return entry;
    ids.add(identityHash);return {...entry,identityHash};
  });
  const expiresAt=Math.min(snapshot.expiresAt,now+OWNER_JOURNAL_RECEIPT_MS);
  const receipt=mintOwnerJournalReceipt(key,scope,snapshot.revision,[...ids],expiresAt,now);
  return receipt?{...ordinary,items,sync:{scope,revision:snapshot.revision,expiresAt,receipt}}:ordinary;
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
