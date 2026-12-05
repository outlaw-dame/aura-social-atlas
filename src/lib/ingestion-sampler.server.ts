import { ingestionObservations, type IngestionCandidate, type IngestionObservation } from './ingestion-candidates';
import { FEDIBUZZ_HOST, tagRelay } from './fedibuzz';
import { fullAcct } from './fedizen-feed';
import { ingestionSnapshotEnabled, ingestionConfigDigest, claimIngestionSnapshot, finishIngestionSnapshot, readIngestionProgress } from './ingestion-snapshot.server';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
import { INGESTION_MAX_SUBSCRIPTIONS, INGESTION_MAX_PAGES, INGESTION_MAX_SCAN, initialIngestionProgress, validIngestionCursor, retainIngestionHints, type IngestionProgress } from './ingestion-progress';
const MIN_INTERVAL_MS = 60_000;
const MAX_BACKOFF_MS = 15 * MIN_INTERVAL_MS;
const PAGE = '/api/v1/timelines/home?limit=20';

type ReadPage = { status: number; data: unknown[]; next?: string };
type Config = { owner: string; handle: string; subscriptions: ReadonlySet<string> };
type Sample = { state: 'ready'; candidates: IngestionCandidate[]; observations: IngestionObservation[]; limited: boolean; progress: IngestionProgress } | { state: 'unavailable' | 'deferred' | 'disabled' };

/** Exact bounded operator configuration; no browser parameters or arbitrary
 * hosts. This is a separate explicitly consented read-only account grant. */
export function ingestionConfig(env: Record<string, string | undefined>): Config | null {
  const owner = env.ATLAS_INGESTION_OWNER_ID ?? '';
  const handle = env.ATLAS_INGESTION_HANDLE ?? '';
  const raw = env.ATLAS_INGESTION_RELAY_ACTORS ?? '';
  if (env.ATLAS_INGESTION_CONSENT !== 'enabled' || env.ATLAS_INGESTION_SAMPLE !== 'verified' || !UUID.test(owner) ||
      handle !== fullAcct(handle) || !handle.endsWith('@fedizen.net') ||
      raw.length > 49_152) return null;
  const actors = raw.split(',').map(s => s.trim());
  if (!actors.length || actors.length > INGESTION_MAX_SUBSCRIPTIONS || new Set(actors).size !== actors.length) return null;
  for (const actor of actors) {
    const prefix = 'https://' + FEDIBUZZ_HOST + '/';
    if (!actor.startsWith(prefix)) return null;
    const [kind, topic, ...rest] = actor.slice(prefix.length).split('/');
    if (rest.length || !topic) return null;
    if (kind === 'tag' && tagRelay(topic)?.actor === actor) continue;
    if (kind === 'instance' && topic.length <= 253 &&
        topic.split('.').length >= 2 && topic.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) continue;
    return null;
  }
  return { owner, handle, subscriptions: new Set(actors) };
}

/** Read-only timeline scope; refuse ordinary Atlas read/write/follow grants.
 * Scope must actually be reported by the connection record. */
export function ingestionGrantAllowed(config: Config, grant: { account_handle?: string | null; scope?: string | null }): boolean {
  const scopes = (grant.scope ?? '').trim().split(/\s+/);
  return fullAcct(grant.account_handle) === config.handle &&
    scopes.includes('read') && scopes.every(s => s === 'read' || /^read:[a-z_]+$/.test(s));
}

/** Bounded incremental traversal. On a new scan, remember the newest
 * wrapper ID, then walk toward the last completed head. If the page budget
 * is consumed, persist the exact continuation and resume it next cycle.
 * Initial bootstrap is bounded; no claim of historical completeness.
 * A missing anchor at the end or exhausted scan marks a sticky coverage gap. */
export async function sampleIngestionPages(
  read: (path: string) => Promise<ReadPage>, subscriptions: ReadonlySet<string>, observedAt: string,
  prior: IngestionProgress = initialIngestionProgress(),
): Promise<Sample> {
  const rows: unknown[]=[];
  const seen=new Set<string>();
  const seenIds=new Set<string>();
  let {anchor,head,cursor,pages,gap}=prior;
  const bootstrap=anchor===null;
  let limited=false;
  const idOf=(row:unknown):string|null=>{
    if(!row || typeof row!=='object' || Array.isArray(row))return null;
    const id=(row as Record<string,unknown>).id;
    return typeof id==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)?id:null;
  };
  const finish=():Sample=>{
    const observations=ingestionObservations(rows,subscriptions,observedAt);
    return {state:'ready',candidates:observations.map(o=>o.candidate),observations,limited:limited||gap||!!cursor,progress:{anchor,head,cursor,pages,gap}};
  };
  for(let i=0;i<INGESTION_MAX_PAGES;i++){
    if(cursor)seen.add(cursor);
    const page=await read(PAGE+(cursor?'&max_id='+encodeURIComponent(cursor):''));
    if(page.status!==200){
      // A throttled later request cannot erase the authorized prefix. Keep
      // the last successful cursor, never advance beyond the failed page.
      if(i>0 && (page.status===429 || page.status===503)){
        limited=true;
        if(bootstrap){anchor=head;head=null;cursor=null;pages=0;}
        return finish();
      }
      return {state:'unavailable'};
    }
    if(!Array.isArray(page.data) || page.data.length>20)return {state:'unavailable'};
    // Every wrapper must have an unambiguous local ID for watermark traversal.
    const ids=page.data.map(idOf);
    if(ids.some(id=>id===null || seenIds.has(id))||new Set(ids).size!==ids.length)return {state:'unavailable'};
    for(const id of ids)if(id)seenIds.add(id);
    if(head===null && ids.length)head=ids[0]!;
    const boundary=anchor===null?-1:ids.indexOf(anchor);
    rows.push(...(boundary>=0?page.data.slice(0,boundary):page.data));
    pages++;
    if(boundary>=0 || !page.next){
      if(boundary<0 && !bootstrap && head!==null)gap=true;
      if(page.data.length===20 && !page.next)limited=true;
      anchor=head??anchor;head=null;cursor=null;pages=0;
      return finish();
    }
    if(!validIngestionCursor(page.next) || seen.has(page.next) || !page.data.length)return {state:'unavailable'};
    cursor=page.next;
    if(pages>=INGESTION_MAX_SCAN || (bootstrap && i===INGESTION_MAX_PAGES-1)){
      limited=true;gap=gap||!bootstrap;
      anchor=head??anchor;head=null;cursor=null;pages=0;
      return finish();
    }
  }
  return finish();
}

/** Single-process admission; the eventual scheduler still requires one
 * durable cross-replica lease. Never start a timer or run from page views. */
export class IngestionSampler {
  private pending: Promise<Sample> | null = null;
  private nextAt = 0;
  private failures = 0;
  constructor(private readonly work: () => Promise<Sample>, private readonly now = Date.now) {}
  run(): Promise<Sample> {
    if (this.pending) return this.pending;
    if (this.now() < this.nextAt) return Promise.resolve({ state: 'deferred' });
    const task = Promise.resolve().then(this.work).catch((): Sample => ({ state: 'unavailable' })).then(result => {
      this.failures = result.state === 'unavailable' ? Math.min(4, this.failures + 1) : 0;
      this.nextAt = this.now() + Math.min(MAX_BACKOFF_MS, MIN_INTERVAL_MS * 2 ** this.failures);
      return result;
    }).finally(() => { if (this.pending === task) this.pending = null; });
    this.pending = task;
    return task;
  }
}

async function sampleConfiguredIngestion(): Promise<Sample> {
  const config = ingestionConfig(process.env);
  if (!config || !ingestionSnapshotEnabled()) return { state: 'disabled' };
  const [{ ownerWitnessEnabled }, { sharedFedizenBudgetEnabled }] = await Promise.all([
    import('./fedizen-owner-batch-witness.server'), import('./fedizen-shared-budget.server'),
  ]);
  // Never enable a background account with only local grant/budget fences.
  if (!ownerWitnessEnabled() || !sharedFedizenBudgetEnabled()) return { state: 'disabled' };
  const { tokenFor, fedizenGet } = await import('./fedizen.server');
  const grant = await tokenFor(config.owner);
  if (!grant || !ingestionGrantAllowed(config, grant)) return { state: 'unavailable' };
  const digest = await ingestionConfigDigest(config);
  const ticket = await claimIngestionSnapshot(digest);
  if (!ticket) return { state: 'deferred' };
  const prior = await readIngestionProgress(digest, ticket);
  if (!prior) return { state: 'unavailable' };
  const { ownerPersonalRead } = await import('./owner-personal-read.server');
  const result = await ownerPersonalRead(config.owner, grant, () => sampleIngestionPages(
    path => fedizenGet(grant.access_token, path, { background: true, freshProvider: true }),
    config.subscriptions, new Date().toISOString(), prior.progress,
  ));
  const sample = result.ok ? result.value : { state: 'unavailable' as const };
  const retained = sample.state === 'ready' ? retainIngestionHints(sample.candidates, prior.candidates, Date.now()) : null;
  const snapshot = sample.state === 'ready' && retained ? { candidates: retained.candidates, limited: sample.limited || retained.limited, progress: sample.progress } : null;
  const published = await finishIngestionSnapshot(digest, ticket, snapshot, sample.state==='ready'?sample.observations:[]);
  return published ? sample : { state: 'unavailable' };
}

const sampler = new IngestionSampler(sampleConfiguredIngestion);
// Internal worker entry only. No HTTP endpoint, scheduler or user-facing
// publication. Writes only identity hints under the gated SQL lease.
export const runConfiguredIngestionSample = () => sampler.run();
