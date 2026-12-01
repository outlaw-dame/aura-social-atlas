/**
 * Server-only, best-effort cross-replica LIVE grant-retirement hint.
 *
 * PostgreSQL emits a change to the token-free, service-role-only
 * atlas_live_owner_grant_signals row IN THE SAME TRANSACTION as a
 * Fedizen grant replacement or deletion. Supabase Realtime broadcasts
 * the resulting UPDATE/DELETE after commit. Exactly one channel per
 * Atlas process, not per owner, tab, session or hub. No bearer ever
 * crosses Realtime or appears in the log.
 *
 * Realtime can delay, reorder, or lose events across outages. This module
 * is ONLY an accelerator; the service-only canonical PostgreSQL witness
 * before private events/chunks MUST remain enabled and authoritative.
 * Never treat SUBSCRIBED as revocation certification. #325 stays open.
 */
import { ownerWitnessEnabled } from './fedizen-owner-batch-witness.server';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
const MAX_HANDLERS = 8;

export type RemoteGrantRetirement = {
  ownerId: string;
  /** Old consent generation, not a token, bearer hash or new grant. */
  previousGeneration: string;
};

type RawChange = {
  eventType?: unknown;
  old?: unknown;
};

export function parseRemoteGrantRetirement(payload: unknown): RemoteGrantRetirement | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { eventType, old } = payload as RawChange;
  if (eventType !== 'UPDATE' && eventType !== 'DELETE') return null;
  if (!old || typeof old !== 'object' || Array.isArray(old)) return null;
  const { owner_id: ownerId, consent_generation: generation } = old as Record<string, unknown>;
  if (typeof ownerId !== 'string' || !UUID.test(ownerId) ||
      typeof generation !== 'string' || !UUID.test(generation)) return null;
  return { ownerId, previousGeneration: generation };
}

type Listener = (value: RemoteGrantRetirement) => void;
const listeners = new Set<Listener>();

export function onRemoteGrantRetirement(listener: Listener): () => void {
  if (!listeners.has(listener) && listeners.size >= MAX_HANDLERS)
    throw new Error('Atlas remote grant listener capacity exceeded');
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Exported for deterministic owner-isolation and malicious-payload tests. */
export function dispatchRemoteGrantRetirement(payload: unknown): boolean {
  const signal = parseRemoteGrantRetirement(payload);
  if (!signal) return false;
  for (const listener of listeners) {
    try { listener(signal); } catch {
      // Never let a broken optional observer interrupt the others, and
      // never log owner identifiers, generations or untrusted payloads.
      console.warn('Atlas owner grant signal observer failed');
    }
  }
  return true;
}

type Channel = {
  on(
    kind: 'postgres_changes',
    filter: { event: '*'; schema: 'public'; table: 'atlas_live_owner_grant_signals' },
    handler: (payload: unknown) => void,
  ): Channel;
  subscribe(handler: (status: string) => void): Channel;
};
type RealtimeClient = {
  channel(name: string, config?: { config: { private: true } }): Channel;
  removeChannel(channel: Channel): Promise<unknown>;
};

export const ownerSignalDeps = {
  enabled: () => ownerWitnessEnabled() &&
    process.env['ATLAS_FEDIZEN_LIVE_REVOCATION_SIGNAL'] === 'enabled',
  client: async (): Promise<RealtimeClient> => {
    const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
    // Service-role credentials remain ONLY on the Nitro server; the table
    // has RLS enabled, no public SELECT grant, and no client-side handler.
    return supabaseAdmin as unknown as RealtimeClient;
  },
};

let channel: Channel | null = null;
let client: RealtimeClient | null = null;
let starting = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let attempts = 0;
let serial = 0;

function scheduleRetry() {
  if (!ownerSignalDeps.enabled() || retryTimer) return;
  const delay = RETRY_MS[Math.min(attempts++, RETRY_MS.length - 1)];
  // Bounded exponential backoff, with jitter to avoid a simultaneous
  // reconnect spike when multiple Railway replicas lose Realtime together.
  retryTimer = setTimeout(() => {
    retryTimer = null;
    ensureLiveOwnerGrantSignal();
  }, delay + Math.floor(Math.random() * Math.min(delay / 4, 1000)));
  (retryTimer as { unref?: () => void }).unref?.();
}

/** Exactly one subscriber per PROCESS; called lazily from active live paths. */
export function ensureLiveOwnerGrantSignal(): void {
  if (!ownerSignalDeps.enabled() || channel || starting || retryTimer) return;
  starting = true;
  const mine = ++serial;
  void ownerSignalDeps.client().then(provider => {
    if (serial !== mine) return;
    if (!ownerSignalDeps.enabled()) { starting = false; return; }
    client = provider;
    const next = provider.channel('atlas-server-owner-grant-changes', {
      config: { private: true },
    });
    channel = next;
    starting = false;
    next.on('postgres_changes', {
      event: '*', schema: 'public', table: 'atlas_live_owner_grant_signals',
    }, payload => {
      if (serial === mine && channel === next && ownerSignalDeps.enabled())
        dispatchRemoteGrantRetirement(payload);
    }).subscribe(status => {
      if (serial !== mine || channel !== next) return;
      if (status === 'SUBSCRIBED') {
        attempts = 0;
        return;
      }
      if (status !== 'CHANNEL_ERROR' && status !== 'TIMED_OUT' && status !== 'CLOSED') return;
      // Reconnect must never turn off canonical per-chunk owner witnesses.
      channel = null;
      void Promise.resolve(provider.removeChannel(next)).catch(() => undefined)
        .finally(() => { if (serial === mine) scheduleRetry(); });
    });
  }).catch(() => {
    if (serial !== mine) return;
    starting = false;
    channel = null;
    scheduleRetry();
  });
}

/** Tests only: stop the optional channel without affecting any owner grant. */
export function _resetLiveOwnerGrantSignalForTests(): void {
  serial++;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  attempts = 0;
  starting = false;
  const old = channel, oldClient = client;
  channel = null;
  client = null;
  if (old && oldClient) void oldClient.removeChannel(old).catch(() => undefined);
}
