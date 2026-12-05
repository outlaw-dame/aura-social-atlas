import {createHash} from 'node:crypto';
import {ingestionJournalEnabled} from './ingestion-live-revision.server';
import {atomicBlocklistEnabled} from './atlas-blocklist-snapshot.server';
import {grantSha256} from './fedizen-rate-limit';
import {ownerJournalScope,mintOwnerJournalReceipt,OWNER_JOURNAL_RECEIPT_MS} from './ingestion-owner-journal.server';
import type {VersionedIngestionSnapshot} from './ingestion-snapshot.server';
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
