/** Conditional blocklist evidence; never a durable authorization lease.
 * Every read requires a successful canonical RPC, including cache hits.
 * Only this owner can reuse a prior revision. No provider credentials or
 * permission decisions are retained. Disabled until SQL rollout acceptance. */
import { MAX_BLOCKED_SERVERS, normalizeServer } from './server-blocklist';
import { onModerationInvalidated } from './moderation-change.server';

type Entry = { revision: string; domains: readonly string[]; charge: number };
export type BlocklistEvidence = { domains: readonly string[]; revision: string; isCurrent: () => boolean };
export type BlocklistRead = (ownerId: string, revision: string | null) => Promise<unknown>;
const REVISION = /^[a-f0-9]{64}$/;
const MAX_OWNERS = 128;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ACTIVE = 128;
const PUBLICATION_WINDOW_MS = 30_000;

export class ConditionalBlocklists {
  private cache = new Map<string, Entry>();
  private pending = new Map<string, Promise<BlocklistEvidence | null>>();
  private bytes = 0;
  private active = 0;
  constructor(private readonly readRpc: BlocklistRead, private readonly now = Date.now) {}

  private drop(owner: string) {
    const old = this.cache.get(owner);
    if (old) this.bytes -= old.charge;
    this.cache.delete(owner);
  }

  invalidate(owner: string) {
    this.drop(owner);
    // The old request may finish, but cannot refill a withdrawn entry.
    this.pending.delete(owner);
  }

  async read(owner: string): Promise<BlocklistEvidence | null> {
    const running = this.pending.get(owner);
    if (running) {
      const result = await running;
      return result?.isCurrent() ? result : null;
    }
    if (this.active >= MAX_ACTIVE) return null;
    this.active++;
    const known = this.cache.get(owner);
    let task!: Promise<BlocklistEvidence | null>;
    task = Promise.resolve().then(async () => {
      const raw = await this.readRpc(owner, known?.revision ?? null);
      if (this.pending.get(owner) !== task) return null;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const value = raw as Record<string, unknown>;
      if (typeof value.revision !== 'string' || !REVISION.test(value.revision)) return null;
      let entry: Entry;
      if (value.unchanged === true) {
        if (!known || this.cache.get(owner) !== known || value.revision !== known.revision || 'domains' in value) return null;
        entry = known;
      } else if (value.unchanged === false && Array.isArray(value.domains) && value.domains.length <= MAX_BLOCKED_SERVERS) {
        const domains: string[] = [];
        const unique = new Set<string>();
        for (const domain of value.domains) {
          if (typeof domain !== 'string' || normalizeServer(domain) !== domain || unique.has(domain)) return null;
          unique.add(domain);
          domains.push(domain);
        }
        // Conservative memory accounting: per-string overhead and UTF-16.
        const charge = 256 + domains.reduce((n, domain) => n + 64 + domain.length * 2, 0);
        entry = { revision: value.revision, domains: Object.freeze(domains), charge };
      } else return null;
      if (entry.charge > MAX_BYTES) return null;
      this.drop(owner);
      while (this.cache.size >= MAX_OWNERS || this.bytes + entry.charge > MAX_BYTES) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) return null;
        this.drop(oldest);
      }
      this.cache.set(owner, entry);
      this.bytes += entry.charge;
      const at = this.now();
      return { domains: entry.domains, revision: entry.revision,
        isCurrent: () => this.cache.get(owner) === entry && this.now() - at >= 0 && this.now() - at < PUBLICATION_WINDOW_MS };
    }).catch(() => null).then(result => {
      if (this.pending.get(owner) === task && !result) this.drop(owner);
      return result;
    }).finally(() => {
      this.active--;
      if (this.pending.get(owner) === task) this.pending.delete(owner);
    });
    this.pending.set(owner, task);
    const result = await task;
    return result?.isCurrent() ? result : null;
  }
}

export const atomicBlocklistEnabled = () => process.env['ATLAS_ATOMIC_BLOCKLIST_READ'] === 'verified';
const cache = new ConditionalBlocklists(async (owner, revision) => {
  const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
  // Candidate RPC is not in the generated schema until its migration is
  // approved/applied. Constrain the temporary adapter to this exact RPC.
  const client = supabaseAdmin as unknown as {
    rpc(name: 'atlas_blocklist_snapshot', args: { p_user_id: string; p_known_revision: string | null }): {
      abortSignal(signal: AbortSignal): PromiseLike<{ data: unknown; error: unknown }>;
    };
  };
  const { data, error } = await client.rpc('atlas_blocklist_snapshot', { p_user_id: owner, p_known_revision: revision })
    .abortSignal(AbortSignal.timeout(2500));
  return error ? null : data;
});
onModerationInvalidated(owner => cache.invalidate(owner));
export const readAtomicBlocklist = (owner: string) => cache.read(owner);
