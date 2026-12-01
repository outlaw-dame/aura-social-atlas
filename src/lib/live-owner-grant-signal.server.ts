/**
 * Server-only, best-effort cross-replica LIVE grant-retirement hint.
 *
 * PostgreSQL writes a PRIVATE Supabase Realtime Broadcast in the SAME
 * TRANSACTION as a Fedizen grant replacement or deletion. One server-only
 * topic is shared by every Atlas Nitro process; no signal table or unsafe
 * Postgres Changes DELETE publication exists. Supabase Realtime delivers
 * broadcasts after commit. No bearer ever crosses the channel or logs.
 *
 * Realtime can delay, reorder, or lose events across outages. This module
 * is ONLY an accelerator; the service-only canonical PostgreSQL witness
 * before private events/chunks MUST remain enabled and authoritative.
 * Never treat SUBSCRIBED as revocation certification. #325 stays open.
 */
import { ownerWitnessEnabled } from './fedizen-owner-batch-witness.server';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
/** Never allow a silent/half-open subscription handshake to last forever. */
export const LIVE_SIGNAL_JOIN_DEADLINE_MS = 15_000;
const MAX_HANDLERS = 8;

export type RemoteGrantRetirement = {
  ownerId: string;
  /** Old consent generation, not a token, bearer hash or new grant. */
  previousGeneration: string;
};

type RawBroadcast = {
  event?: unknown;
  payload?: unknown;
};

export function parseRemoteGrantRetirement(payload: unknown): RemoteGrantRetirement | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { event, payload: detail } = payload as RawBroadcast;
  if (event !== 'retire') return null;
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const { owner_id: ownerId, previous_generation: generation } = detail as Record<string, unknown>;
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
    kind: 'broadcast',
    filter: { event: 'retire' },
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
  /** Injectable for deterministic timeout and late-ACK tests, not a rollout control. */
  joinDeadlineMs: LIVE_SIGNAL_JOIN_DEADLINE_MS,
};

let channel: Channel | null = null;
let client: RealtimeClient | null = null;
let starting = false;
let joined = false;
/** Removal in progress must block a second channel, even if a user opens a new tab. */
let closing = false;
let joinTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let attempts = 0;
let serial = 0;

/** No account IDs or other sensitive state escape server memory. */
export function liveOwnerSignalState(): {
  phase: 'disabled' | 'idle' | 'connecting' | 'subscribed' | 'closing' | 'retrying';
  retryAttempts: number;
} {
  if (!ownerSignalDeps.enabled()) return { phase: 'disabled', retryAttempts: attempts };
  return {
    phase: closing ? 'closing' : retryTimer ? 'retrying' :
      joined ? 'subscribed' : starting || channel ? 'connecting' : 'idle',
    retryAttempts: attempts,
  };
}

function clearJoinTimer() {
  if (!joinTimer) return;
  clearTimeout(joinTimer);
  joinTimer = null;
}
function scheduleRetry() {
  if (!ownerSignalDeps.enabled() || retryTimer) return;
  const delay = RETRY_MS[Math.min(attempts++, RETRY_MS.length - 1)];
  // Jitter bounds the reconnect burst if several replicas lose Realtime.
  retryTimer = setTimeout(() => {
    retryTimer = null;
    ensureLiveOwnerGrantSignal();
  }, delay + Math.floor(Math.random() * Math.min(delay / 4, 1000)));
  (retryTimer as { unref?: () => void }).unref?.();
}

/**
 * Fence all callbacks from a failed JOIN before waiting on SDK removal.
 * A lingering removeChannel() must not produce parallel unbounded channels;
 * retry follows its completion. Canonical SQL still gates every private byte.
 */
function retire(mine: number) {
  if (serial !== mine) return;
  ++serial;
  clearJoinTimer();
  const stale = channel, provider = client;
  channel = null;
  client = null;
  starting = false;
  joined = false;
  if (stale && provider) {
    closing = true;
    void Promise.resolve().then(() => provider.removeChannel(stale))
      .catch(() => undefined)
      .finally(() => {
        // Do not let an old SDK removal race a reset or a newer join.
        if (serial !== mine + 1) return;
        closing = false;
        scheduleRetry();
      });
  } else {
    scheduleRetry();
  }
}

/** Exactly one subscriber per process; created only from active live paths. */
export function ensureLiveOwnerGrantSignal(): void {
  if (!ownerSignalDeps.enabled() || channel || starting || closing || retryTimer) return;
  starting = true;
  joined = false;
  const mine = ++serial;
  const deadline = Number.isFinite(ownerSignalDeps.joinDeadlineMs)
    ? Math.max(1, Math.min(ownerSignalDeps.joinDeadlineMs, LIVE_SIGNAL_JOIN_DEADLINE_MS))
    : LIVE_SIGNAL_JOIN_DEADLINE_MS;
  // Starts BEFORE resolving Supabase client import/creation. A provider that
  // never resolves or never acknowledges SUBSCRIBED cannot lock this worker.
  joinTimer = setTimeout(() => {
    if (serial === mine && !joined) retire(mine);
  }, deadline);
  (joinTimer as { unref?: () => void }).unref?.();
  void Promise.resolve().then(ownerSignalDeps.client).then(provider => {
    if (serial !== mine) return; // response after timeout/reset, never resurrect
    if (!ownerSignalDeps.enabled()) { retire(mine); return; }
    client = provider;
    const next = provider.channel('atlas-server-owner-grant-changes', {
      config: { private: true },
    });
    channel = next;
    starting = false;
    next.on('broadcast', { event: 'retire' }, payload => {
      if (serial === mine && channel === next && ownerSignalDeps.enabled())
        dispatchRemoteGrantRetirement(payload);
    }).subscribe(status => {
      if (serial !== mine || channel !== next) return;
      if (status === 'SUBSCRIBED') {
        joined = true;
        attempts = 0;
        clearJoinTimer();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        retire(mine);
      }
    });
  }).catch(() => retire(mine));
}

/** Tests only: release the optional channel; never alter canonical grants. */
export function _resetLiveOwnerGrantSignalForTests(): void {
  ++serial;
  clearJoinTimer();
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  attempts = 0;
  starting = false;
  joined = false;
  closing = false;
  const old = channel, oldClient = client;
  channel = null;
  client = null;
  if (old && oldClient)
    void Promise.resolve().then(() => oldClient.removeChannel(old))
      .catch(() => undefined);
}
