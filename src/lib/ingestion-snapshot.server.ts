import { validRelayActionCandidate } from './relay-action-target';
import type { IngestionCandidate, IngestionObservation, RelayIdentityObservation } from './ingestion-candidates';
import { FEDIBUZZ_HOST, tagRelay } from './fedibuzz';
import { INGESTION_MAX_HINTS, INGESTION_MAX_BYTES, validateIngestionProgress, type IngestionProgress } from './ingestion-progress';

type Snapshot = { candidates: IngestionCandidate[]; limited: boolean };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validateIngestionSnapshot(value: unknown): Snapshot | null {
  if (!record(value) || typeof value.limited !== 'boolean' || !Array.isArray(value.candidates) || value.candidates.length > INGESTION_MAX_HINTS) return null;
  const candidates: IngestionCandidate[] = [];
  const seen = new Set<string>();
  for (const c of value.candidates) {
    if (!record(c) || Object.keys(c).length !== 5 ||
        typeof c.objectId !== 'string' || c.objectId.length > 2048 ||
        typeof c.actorId !== 'string' || c.actorId.length > 2048 ||
        typeof c.handle !== 'string' || c.handle.length > 320 ||
        typeof c.statusId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(c.statusId) ||
        typeof c.observedAt !== 'string' || c.observedAt.length > 32 || !Number.isFinite(Date.parse(c.observedAt)) ||
        !validRelayActionCandidate({objectId:c.objectId,actorId:c.actorId,handle:c.handle}) || seen.has(c.objectId)) return null;
    seen.add(c.objectId);
    candidates.push({objectId:c.objectId,actorId:c.actorId,handle:c.handle,statusId:c.statusId,observedAt:c.observedAt});
  }
  return { candidates, limited: value.limited };
}

export async function ingestionConfigDigest(config: { owner: string; handle: string; subscriptions: ReadonlySet<string> }): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(['fedizen-ingestion-v2',config.owner,config.handle,[...config.subscriptions].sort()]));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('');
}

// Explicit gate; RPC names are constrained until the reviewed SQL is applied
// and generated DB types include the exact signatures.
export const ingestionSnapshotEnabled = () => process.env.ATLAS_INGESTION_SNAPSHOT === 'verified';
async function rpc(name: 'atlas_ingestion_claim' | 'atlas_ingestion_finish' | 'atlas_ingestion_snapshot' | 'atlas_ingestion_progress' | 'atlas_ingestion_index_finish' | 'atlas_ingestion_index_finish_versioned' | 'atlas_ingestion_index_page' | 'atlas_ingestion_snapshot_with_revision' | 'atlas_ingestion_index_finish_catalog' | 'atlas_ingestion_relay_catalog', args: Record<string, unknown>): Promise<unknown> {
  const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
  const db = supabaseAdmin as unknown as { rpc(n: string,a: Record<string,unknown>): {abortSignal(signal:AbortSignal):PromiseLike<{data:unknown;error:unknown}>} };
  const {data,error}=await db.rpc(name,args).abortSignal(AbortSignal.timeout(2500));
  if (error) throw Error('INGESTION_SNAPSHOT_UNAVAILABLE');
  return data;
}
export async function claimIngestionSnapshot(config: string): Promise<string | null> {
  if (!ingestionSnapshotEnabled() || !SHA.test(config)) return null;
  const ticket = await rpc('atlas_ingestion_claim',{p_config:config});
  return typeof ticket==='string' && UUID.test(ticket) ? ticket : null;
}
export async function finishIngestionSnapshot(config: string, ticket: string, snapshot: (Snapshot & { progress: IngestionProgress }) | null, observations: readonly IngestionObservation[] = [],relayIdentities:readonly RelayIdentityObservation[]=[]): Promise<boolean> {
  if (!ingestionSnapshotEnabled() || !SHA.test(config) || !UUID.test(ticket)) return false;
  const verified = snapshot && validateIngestionSnapshot(snapshot);
  // Bound the exact serialized body, not just its record count.
  const progress = snapshot && validateIngestionProgress(snapshot.progress);
  const safe = verified && progress && new TextEncoder().encode(JSON.stringify(verified.candidates)).length <= INGESTION_MAX_BYTES ? verified : null;
  const args={p_config:config,p_ticket:ticket,p_candidates:safe?.candidates??null,p_limited:safe?.limited??false,p_progress:safe?progress:null};
  if (ingestionIndexEnabled()) {
    const bounded=safe?boundIngestionObservations(observations):{observations:[],limited:false};
    const batch=validateIngestionObservations(bounded.observations);
    if (!batch) return false;
    if(ingestionRelayCatalogEnabled()){
      const identities=validateRelayIdentityObservations(safe?relayIdentities:[]);
      if(!identities)return false;
      return await rpc('atlas_ingestion_index_finish_catalog',{...args,p_limited:args.p_limited||bounded.limited,p_observations:batch,p_relays:identities})===true&&(!snapshot||!!safe);
    }
    return await rpc(ingestionIndexJournalEnabled()?'atlas_ingestion_index_finish_versioned':'atlas_ingestion_index_finish',{...args,p_limited:args.p_limited||bounded.limited,p_observations:batch})===true && (!snapshot || !!safe);
  }
  return await rpc('atlas_ingestion_finish',args)===true && (!snapshot || !!safe);
}
export async function readIngestionSnapshot(config: string): Promise<Snapshot | null> {
  if (!ingestionSnapshotEnabled() || !SHA.test(config)) return null;
  try { return validateIngestionSnapshot(await rpc('atlas_ingestion_snapshot',{p_config:config})); }
  catch { return null; }
}

/** Exact committed rolling membership and its revision from one SQL statement.
 * This is not an authoritative snapshot of the larger indexed candidate set. */
export type VersionedIngestionSnapshot=Snapshot&{revision:string;expiresAt:number};
export function validateVersionedIngestionSnapshot(value:unknown,now=Date.now()):VersionedIngestionSnapshot|null{
  if(!record(value)||Object.keys(value).length!==4||typeof value.revision!=='string'||!SHA.test(value.revision)||
    typeof value.expiresAt!=='number'||!Number.isSafeInteger(value.expiresAt)||value.expiresAt<=now||value.expiresAt>now+305_000)return null;
  const verified=validateIngestionSnapshot(value);
  return verified?{...verified,revision:value.revision,expiresAt:Math.min(value.expiresAt,now+300_000)}:null;
}
export async function readVersionedIngestionSnapshot(config:string):Promise<VersionedIngestionSnapshot|null>{
  if(!ingestionSnapshotEnabled()||!SHA.test(config))return null;
  try{return validateVersionedIngestionSnapshot(await rpc('atlas_ingestion_snapshot_with_revision',{p_config:config}));}catch{return null;}
}

/** Private checkpoint metadata only for the current unexpired lease.
 * A failed read is not a fresh bootstrap: that would lose the watermark. */
export async function readIngestionProgress(config:string,ticket:string):Promise<(Snapshot & {progress:IngestionProgress})|null>{
  if(!ingestionSnapshotEnabled() || !SHA.test(config) || !UUID.test(ticket))return null;
  try{
    const raw=await rpc('atlas_ingestion_progress',{p_config:config,p_ticket:ticket});
    if(!record(raw))return null;
    const snapshot=validateIngestionSnapshot(raw);
    const progress=validateIngestionProgress(raw.progress);
    return snapshot&&progress?{...snapshot,progress}:null;
  }catch{return null;}
}

export const ingestionIndexEnabled = () => process.env.ATLAS_INGESTION_INDEX === 'verified';
/** Separate rollout gate: a missing versioned writer is an error, never a
 * fallback to an unversioned write which could claim continuity. */
export const ingestionIndexJournalEnabled=()=>ingestionSnapshotEnabled()&&ingestionIndexEnabled()&&process.env.ATLAS_INGESTION_JOURNAL==='verified'&&process.env.ATLAS_INGESTION_INDEX_JOURNAL==='verified';
export function validIngestionRelay(actor:unknown):actor is string {
  if(typeof actor!=='string'||actor.length>300)return false;
  const prefix='https://'+FEDIBUZZ_HOST+'/';
  if(!actor.startsWith(prefix))return false;
  const [kind,topic,...extra]=actor.slice(prefix.length).split('/');
  if(extra.length||!topic)return false;
  if(kind==='tag')return tagRelay(topic)?.actor===actor;
  return kind==='instance'&&topic.length<=253&&topic.split('.').length>=2&&
    topic.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s));
}
const INDEX_CANDIDATE_BYTES=16_000, INDEX_BATCH_BYTES=750_000;
const utf8Bytes=(value:unknown)=>new TextEncoder().encode(JSON.stringify(value)).length;
/** A valid but unusually large identity must not poison every later scan.
 * Preserve the checkpoint, explicitly mark limited coverage, and admit the
 * remaining observations within the exact compact byte budget. */
export function boundIngestionObservations(value:readonly IngestionObservation[]) {
  const observations:IngestionObservation[]=[];
  let bytes=2,limited=false;
  for(const entry of value){
    const size=utf8Bytes(entry)+1;
    const host=entry.candidate.handle.trim().replace(/^@/,'').split('@')[1]?.toLowerCase();
    // SQL deliberately accepts only literal named authorities, not alternate
    // URL-parser spellings (encoded hosts, whitespace or Unicode aliases).
    const literal=(url:string)=>/^https:\/\/([^/?#]+)/i.exec(url)?.[1]?.toLowerCase();
    const compatible=(url:string)=>!!host&&(literal(url)===host||literal(url)===host+':443');
    if(!compatible(entry.candidate.objectId)||!compatible(entry.candidate.actorId)||utf8Bytes(entry.candidate)>INDEX_CANDIDATE_BYTES||bytes+size>INDEX_BATCH_BYTES){limited=true;continue;}
    observations.push(entry);bytes+=size;
  }
  return {observations,limited};
}
export function validateIngestionObservations(value:unknown):IngestionObservation[]|null{
  if(!Array.isArray(value)||value.length>120)return null;
  const out:IngestionObservation[]=[];
  const seen=new Set<string>();
  let memberships=0;
  for(const entry of value){
    if(!record(entry)||Object.keys(entry).length!==2||!Array.isArray(entry.relayActors)||
      !entry.relayActors.length||entry.relayActors.length>120||!entry.relayActors.every(validIngestionRelay)||
      new Set(entry.relayActors).size!==entry.relayActors.length)return null;
    const candidate=validateIngestionSnapshot({candidates:[entry.candidate],limited:false})?.candidates[0];
    if(!candidate||utf8Bytes(candidate)>INDEX_CANDIDATE_BYTES||seen.has(candidate.objectId))return null;
    memberships+=entry.relayActors.length;
    if(memberships>120)return null;
    seen.add(candidate.objectId);out.push({candidate,relayActors:[...entry.relayActors]});
  }
  return utf8Bytes(out)<=INDEX_BATCH_BYTES?out:null;
}

type IndexCursor={seenAt:string;key:string};
export type IngestionIndexPage=Snapshot&{next:IndexCursor|null};
type IndexSelection={relay?:string;origin?:string;limit?:number;before?:IndexCursor};
function validIndexCursor(cursor:unknown):cursor is IndexCursor{
  return record(cursor)&&Object.keys(cursor).length===2&&typeof cursor.seenAt==='string'&&cursor.seenAt.length<=40&&
    Number.isFinite(Date.parse(cursor.seenAt))&&typeof cursor.key==='string'&&SHA.test(cursor.key);
}
/** Internal only: authenticated viewer routes must establish current owner
 * policy and hydrate every returned hint under that viewer's grant. A cursor
 * is a traversal hint, never permission. */
export async function readIngestionIndex(config:string,selection:IndexSelection={}):Promise<IngestionIndexPage|null>{
  if(!ingestionSnapshotEnabled()||!ingestionIndexEnabled()||!SHA.test(config))return null;
  const {relay,origin,before,limit=20}=selection;
  if(!Number.isInteger(limit)||limit<1||limit>40||
    (relay!==undefined&&(!validIngestionRelay(relay)||origin!==undefined))||
    (origin!==undefined&&(origin.length>253||origin.split('.').length<2||!origin.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))))||
    (before!==undefined&&!validIndexCursor(before)))return null;
  try{
    const raw=await rpc('atlas_ingestion_index_page',{p_config:config,p_relay:relay??null,p_origin:origin??null,p_limit:limit,p_before:before?.seenAt??null,p_before_key:before?.key??null});
    if(!record(raw)||!(raw.next===null||validIndexCursor(raw.next)))return null;
    const page=validateIngestionSnapshot(raw);
    if(!page||page.candidates.length>limit||page.limited!==(raw.next!==null))return null;
    return {...page,next:raw.next};
  }catch{return null;}
}

/** Separate opt-in; a missing catalog writer must never fall back to a
 * versioned writer that cannot maintain the catalog. */
export const ingestionRelayCatalogEnabled=()=>ingestionIndexJournalEnabled()&&process.env.ATLAS_INGESTION_RELAY_CATALOG==='verified';
export function validateRelayIdentityObservations(raw:unknown):RelayIdentityObservation[]|null{
  if(!Array.isArray(raw)||raw.length>120||utf8Bytes(raw)>48000)return null;
  const seen=new Set<string>(),out:RelayIdentityObservation[]=[];
  for(const row of raw){
    if(!record(row)||Object.keys(row).length!==2||!validIngestionRelay(row.actor)||typeof row.nativeId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(row.nativeId))return null;
    const key=row.actor+'|'+row.nativeId;
    if(seen.has(key))return null;
    seen.add(key);out.push({actor:row.actor,nativeId:row.nativeId});
  }
  return out;
}
export type RelayCatalog={revision:string;expiresAt:number;relays:RelayIdentityObservation[]};
export function validateRelayCatalog(raw:unknown,subscriptions:ReadonlySet<string>,now=Date.now()):RelayCatalog|null{
  if(!record(raw)||Object.keys(raw).length!==3||typeof raw.revision!=='string'||!SHA.test(raw.revision)||typeof raw.expiresAt!=='number'||!Number.isSafeInteger(raw.expiresAt)||raw.expiresAt<=now||raw.expiresAt>now+305000||subscriptions.size>128||!Array.isArray(raw.relays)||raw.relays.length>128||utf8Bytes(raw.relays)>50000)return null;
  const actors=new Set<string>(),ids=new Set<string>(),relays:RelayIdentityObservation[]=[];
  for(const row of raw.relays){
    if(!record(row)||Object.keys(row).length!==2||!validIngestionRelay(row.actor)||!subscriptions.has(row.actor)||typeof row.nativeId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(row.nativeId)||actors.has(row.actor)||ids.has(row.nativeId))return null;
    actors.add(row.actor);ids.add(row.nativeId);relays.push({actor:row.actor,nativeId:row.nativeId});
  }
  return {revision:raw.revision,expiresAt:Math.min(raw.expiresAt,now+300000),relays};
}
/** One bounded service-only read; no viewer state or relationship permission. */
export async function readIngestionRelayCatalog(config:string,subscriptions:ReadonlySet<string>):Promise<RelayCatalog|null>{
  if(!ingestionRelayCatalogEnabled()||!SHA.test(config)||subscriptions.size>128)return null;
  try{return validateRelayCatalog(await rpc('atlas_ingestion_relay_catalog',{p_config:config}),subscriptions);}
  catch{return null;}
}

/** Separate rollout gate; catalog activation alone must never expose a followed feed. */
export const ingestionFollowedFeedEnabled=()=>ingestionRelayCatalogEnabled()&&process.env.ATLAS_INGESTION_SPOTLIGHT==='verified'&&process.env.ATLAS_INGESTION_FOLLOWED_FEED==='verified';

/** New-only followed retrieval is separately opt-in; existing reads unchanged. */
export const ingestionFollowedIncrementEnabled=()=>ingestionFollowedFeedEnabled()&&process.env.ATLAS_INGESTION_FOLLOWED_INCREMENTAL==='verified';

/** Separately disabled until multi-window acceptance qualifies. */
export const ingestionFollowedBatchEnabled=()=>ingestionFollowedIncrementEnabled()&&process.env.ATLAS_INGESTION_FOLLOWED_BATCH==='verified';

export const ingestionFollowedAppendEnabled=()=>ingestionFollowedBatchEnabled()&&process.env.ATLAS_INGESTION_FOLLOWED_APPEND==='verified';
