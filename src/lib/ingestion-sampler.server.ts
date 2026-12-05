import { ingestionCandidates, type IngestionCandidate } from './ingestion-candidates';
import { FEDIBUZZ_HOST, tagRelay } from './fedibuzz';
import { fullAcct } from './fedizen-feed';
import { ingestionSnapshotEnabled, ingestionConfigDigest, claimIngestionSnapshot, finishIngestionSnapshot } from './ingestion-snapshot.server';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CURSOR = /^[A-Za-z0-9_.~=-]{1,512}$/;
const MIN_INTERVAL_MS = 60_000;
const MAX_BACKOFF_MS = 15 * MIN_INTERVAL_MS;
const PAGE = '/api/v1/timelines/home?limit=20';
const MAX_SUBSCRIPTIONS = 16;
type ReadPage = { status: number; data: unknown[]; next?: string };
type Config = { owner: string; handle: string; subscriptions: ReadonlySet<string> };
type Sample = { state: 'ready'; candidates: IngestionCandidate[]; limited: boolean } | { state: 'unavailable' | 'deferred' | 'disabled' };

/** Exact bounded operator configuration; no browser parameters or arbitrary
 * hosts. This is a separate explicitly consented read-only account grant. */
export function ingestionConfig(env: Record<string, string | undefined>): Config | null {
  const owner = env.ATLAS_INGESTION_OWNER_ID ?? '';
  const handle = env.ATLAS_INGESTION_HANDLE ?? '';
  const raw = env.ATLAS_INGESTION_RELAY_ACTORS ?? '';
  if (env.ATLAS_INGESTION_CONSENT !== 'enabled' || env.ATLAS_INGESTION_SAMPLE !== 'verified' || !UUID.test(owner) ||
      handle !== fullAcct(handle) || !handle.endsWith('@fedizen.net') ||
      raw.length > 8192) return null;
  const actors = raw.split(',').map(s => s.trim());
  if (!actors.length || actors.length > MAX_SUBSCRIPTIONS || new Set(actors).size !== actors.length) return null;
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

/** One bounded rolling observation, not a complete backfill. A later-page
 * failure cannot certify a complete batch; don't advance any checkpoint. */
export async function sampleIngestionPages(
  read: (path: string) => Promise<ReadPage>, subscriptions: ReadonlySet<string>, observedAt: string,
): Promise<Sample> {
  const first = await read(PAGE);
  if (first.status !== 200 || !Array.isArray(first.data) || first.data.length > 20) return { state: 'unavailable' };
  let rows = first.data;
  let limited = !!first.next || rows.length === 20;
  if (first.next && CURSOR.test(first.next)) {
    const second = await read(PAGE + '&max_id=' + encodeURIComponent(first.next));
    if (second.status !== 200 || !Array.isArray(second.data) || second.data.length > 20) return { state: 'unavailable' };
    rows = [...rows, ...second.data];
    limited = !!second.next || second.data.length === 20;
  }
  return { state: 'ready', candidates: ingestionCandidates(rows, subscriptions, observedAt), limited };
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
  const { ownerPersonalRead } = await import('./owner-personal-read.server');
  const result = await ownerPersonalRead(config.owner, grant, () => sampleIngestionPages(
    path => fedizenGet(grant.access_token, path, { background: true, freshProvider: true }),
    config.subscriptions, new Date().toISOString(),
  ));
  const sample = result.ok ? result.value : { state: 'unavailable' as const };
  const published = await finishIngestionSnapshot(digest, ticket, sample.state === 'ready' ? { candidates: sample.candidates, limited: sample.limited } : null);
  return published ? sample : { state: 'unavailable' };
}

const sampler = new IngestionSampler(sampleConfiguredIngestion);
// Internal worker entry only. No HTTP endpoint, scheduler or user-facing
// publication. Writes only identity hints under the gated SQL lease.
export const runConfiguredIngestionSample = () => sampler.run();
