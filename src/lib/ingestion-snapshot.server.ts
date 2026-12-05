import { validRelayActionCandidate } from './relay-action-target';
import type { IngestionCandidate } from './ingestion-candidates';

type Snapshot = { candidates: IngestionCandidate[]; limited: boolean };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validateIngestionSnapshot(value: unknown): Snapshot | null {
  if (!record(value) || typeof value.limited !== 'boolean' || !Array.isArray(value.candidates) || value.candidates.length > 40) return null;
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
  const bytes = new TextEncoder().encode(JSON.stringify(['fedizen-ingestion-v1',config.owner,config.handle,[...config.subscriptions].sort()]));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('');
}

// Explicit gate; RPC names are constrained until the reviewed SQL is applied
// and generated DB types include the exact signatures.
export const ingestionSnapshotEnabled = () => process.env.ATLAS_INGESTION_SNAPSHOT === 'verified';
async function rpc(name: 'atlas_ingestion_claim' | 'atlas_ingestion_finish' | 'atlas_ingestion_snapshot', args: Record<string, unknown>): Promise<unknown> {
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
export async function finishIngestionSnapshot(config: string, ticket: string, snapshot: Snapshot | null): Promise<boolean> {
  if (!ingestionSnapshotEnabled() || !SHA.test(config) || !UUID.test(ticket)) return false;
  const verified = snapshot && validateIngestionSnapshot(snapshot);
  // Bound the exact serialized body, not just its record count.
  const safe = verified && new TextEncoder().encode(JSON.stringify(verified.candidates)).length <= 48_000 ? verified : null;
  return await rpc('atlas_ingestion_finish',{p_config:config,p_ticket:ticket,p_candidates:safe?.candidates??null,p_limited:safe?.limited??false})===true && (!snapshot || !!safe);
}
export async function readIngestionSnapshot(config: string): Promise<Snapshot | null> {
  if (!ingestionSnapshotEnabled() || !SHA.test(config)) return null;
  try { return validateIngestionSnapshot(await rpc('atlas_ingestion_snapshot',{p_config:config})); }
  catch { return null; }
}
