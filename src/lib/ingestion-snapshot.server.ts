import { validRelayActionCandidate } from './relay-action-target';
import type { IngestionCandidate } from './ingestion-candidates';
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
async function rpc(name: 'atlas_ingestion_claim' | 'atlas_ingestion_finish' | 'atlas_ingestion_snapshot' | 'atlas_ingestion_progress', args: Record<string, unknown>): Promise<unknown> {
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
export async function finishIngestionSnapshot(config: string, ticket: string, snapshot: (Snapshot & { progress: IngestionProgress }) | null): Promise<boolean> {
  if (!ingestionSnapshotEnabled() || !SHA.test(config) || !UUID.test(ticket)) return false;
  const verified = snapshot && validateIngestionSnapshot(snapshot);
  // Bound the exact serialized body, not just its record count.
  const progress = snapshot && validateIngestionProgress(snapshot.progress);
  const safe = verified && progress && new TextEncoder().encode(JSON.stringify(verified.candidates)).length <= INGESTION_MAX_BYTES ? verified : null;
  return await rpc('atlas_ingestion_finish',{p_config:config,p_ticket:ticket,p_candidates:safe?.candidates??null,p_limited:safe?.limited??false,p_progress:safe?progress:null})===true && (!snapshot || !!safe);
}
export async function readIngestionSnapshot(config: string): Promise<Snapshot | null> {
  if (!ingestionSnapshotEnabled() || !SHA.test(config)) return null;
  try { return validateIngestionSnapshot(await rpc('atlas_ingestion_snapshot',{p_config:config})); }
  catch { return null; }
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
