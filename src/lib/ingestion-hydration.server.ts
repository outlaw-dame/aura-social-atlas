import { verifiedRelayActionTarget, validRelayActionCandidate } from './relay-action-target';
import { compileDiscoveryModeration, type SpotlightModeration } from './spotlight-curation';
import type { IngestionCandidate } from './ingestion-candidates';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
import { INGESTION_MAX_HINTS } from './ingestion-progress';
const MAX_HINTS = INGESTION_MAX_HINTS;
export const MAX_NEW_HYDRATIONS = 3;
type NativeRead = (path: string) => Promise<{ status: number; data: unknown[] }>;
type Evidence = { policy: SpotlightModeration; isCurrent: () => boolean };
/** Shared admission for both the actual hydration plan and receipt capture.
 * Preserve order, exact duplicate rejection and current moderation. */
export function eligibleIngestionHints(hints:readonly IngestionCandidate[],evidence:Evidence):IngestionCandidate[]{
  if(hints.length>MAX_HINTS||evidence.policy.domainCoverage!=='complete'||!evidence.isCurrent())return [];
  const policy=compileDiscoveryModeration(evidence.policy),counts=new Map<string,number>();
  for(const hint of hints)counts.set(hint.objectId,(counts.get(hint.objectId)??0)+1);
  return hints.filter(hint=>counts.get(hint.objectId)===1&&ID.test(hint.statusId)&&validRelayActionCandidate(hint)&&
    policy.allowsSources([{handle:hint.handle,actorUrl:hint.actorId}],true));
}

/** Use only provider data already read as this viewer within this authorized
 * batch. The source account's snapshot cannot be passed as provider data.
 * Only missing candidates may need bounded fresh per-viewer GETs. No import,
 * remote URL fetch, shared viewer cache, retries or alternate credentials.
 * Caller MUST be inside ownerPersonalRead and apply Atlas text/semantic
 * rules before displaying results. An optional source failure is separate
 * from the mandatory viewer policy. */
export async function hydrateIngestionCandidates(
  hints: readonly IngestionCandidate[], viewerRows: readonly unknown[],
  evidence: Evidence, read: NativeRead,
): Promise<{ rows: Record<string,unknown>[]; limited: boolean; unavailable: boolean }> {
  const none = {rows:[],limited:true,unavailable:true};
  if (hints.length > MAX_HINTS || viewerRows.length > 80 ||
      evidence.policy.domainCoverage !== 'complete' || !evidence.isCurrent()) return none;
  const byObject = new Map<string,unknown[]>();
  for (const row of viewerRows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const id = (row as Record<string,unknown>).uri;
    if (typeof id !== 'string') continue;
    const list=byObject.get(id)??[]; list.push(row); byObject.set(id,list);
  }
  const rows: Record<string,unknown>[]=[];
  const missing: IngestionCandidate[]=[];
  const exact = (hits: unknown[], hint: IngestionCandidate) => {
    const target=verifiedRelayActionTarget(hits,hint,evidence.policy);
    return target?.id===hint.statusId ? target : null;
  };
  for(const hint of eligibleIngestionHints(hints,evidence)) {
    const existing=byObject.get(hint.objectId);
    if(existing) {
      const found=exact(existing,hint);
      if(found) rows.push(found);
      // A denied/conflicting existing observation is not a reason to try
      // another transport and turn a denial into an allow.
    } else missing.push(hint);
  }
  let unavailable=false;
  let attempted=0;
  // Sequential low-priority requests deliberately bounded; stop on budget
  // refusal or transient failure instead of exhausting shared read capacity.
  for(const hint of missing.slice(0,MAX_NEW_HYDRATIONS)) {
    if(!evidence.isCurrent()) return none;
    attempted++;
    let answer;
    try { answer=await read('/api/v1/statuses/'+hint.statusId); }
    catch { unavailable=true; break; }
    if(!evidence.isCurrent()) return none;
    if(answer.status===403 || answer.status===404) continue;
    if(answer.status!==200) { unavailable=true; break; }
    const found=exact(answer.data,hint);
    if(found) rows.push(found);
  }
  if(!evidence.isCurrent()) return none;
  return {rows,limited:missing.length>attempted,unavailable};
}
