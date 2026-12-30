import { forgetMicrocache, microcached, reuseFor } from './fedizen-microcache';
import { FEDIZEN_READ_BUDGET, fedizenReadBudget } from './fedizen-read-budget';
import { fedizenInstanceBudget, type BudgetClass } from './fedizen-instance-budget';
import { reserveFedizenBudget, spendFedizenBudget, noteSharedFedizenRateLimited } from './fedizen-shared-budget.server';
import { fedizenReadMetrics, type LocalReadRefusal } from './fedizen-read-telemetry';
import { BREAKER, mayAskFedizen, noteFedizenAnswered, noteFedizenTimeout, noteFedizenUnreached, reopenFedizenReads, fedizenPaused } from './fedizen-breaker';
import { noteFedizenFetch as noteFetch } from './fedizen-request-stages.server';
import { FEDIZEN_USER_AGENT, transportDetail, type FedizenTransportFailure } from './fedizen-http';
import { FEDIZEN, FEDIZEN_API_SCOPE } from './fedizen-feed';
import { ingestionConsentFor, requestedIngestionScope, ingestionConsentMatches } from './ingestion-consent.server';
import { accountKey, accountReadEpoch, accountGrantEpoch, isCurrentReadEpoch, isCurrentGrantEpoch, isUsableAccountGrant, retireAccountGrant, validateAccountGrant, activateAccountGrantAfterConnect, grantSha256, cachedStatus, forgetAccountReads, holdForLimit, keepStatus, noteRateLimited, waitLeft } from './fedizen-rate-limit';
import { forgetModeration } from './moderation-cache.server';
import { localOwnerConnectionChanged } from './owner-connection-change.server';
import { z } from 'zod';
import { fedizenOAuthStateKey, fedizenOAuthStatePattern, validFedizenOAuthCallback, type FedizenOAuthPurpose } from './fedizen-oauth-state';
import { capturedRequestSession } from '@/integrations/supabase/request-session.server';

const b64url = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const admin = async () => (await import('@/integrations/supabase/client.server')).supabaseAdmin;

/** Only fixed, non-sensitive failure stages may cross the server logging boundary. */
export type ConnectFailureStage = 'storage' | 'registration-network' | 'registration-http' | 'registration-response';
export class FedizenConnectError extends Error {
  constructor(
    public readonly stage: ConnectFailureStage,
    public readonly httpStatus?: number,
    public readonly transport?: FedizenTransportFailure,
  ) {
    super(stage === 'registration-response' ? 'Fedizen returned invalid OAuth app credentials.' :
      stage === 'registration-http' ? 'Fedizen OAuth app registration unavailable.' :
      stage === 'registration-network' ? 'Fedizen OAuth app registration network unavailable.' :
      'Atlas could not prepare the Fedizen connection.');
    this.name = 'FedizenConnectError';
  }
}


import { readBoundedFedizenJson } from './fedizen-bounded-json';
export { readBoundedFedizenJson } from './fedizen-bounded-json';

export function parseFedizenOAuthApp(payload: unknown): { client_id: string; client_secret: string } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { client_id, client_secret } = payload as Record<string, unknown>;
  if (typeof client_id !== 'string' || !client_id || client_id.length > 4096 ||
    /[\r\n]/.test(client_id)) return null;
  if (typeof client_secret !== 'string' || !client_secret || client_secret.length > 8192 ||
    /[\r\n]/.test(client_secret)) return null;
  return { client_id, client_secret };
}

export async function registerFedizenOAuthApp(
  redirectUri: string,
  fetcher: typeof fetch = fetch,
): Promise<{ client_id: string; client_secret: string }> {
  let response: Response;
  try {
    response = await fetcher(`${FEDIZEN}/api/v1/apps`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
      body: JSON.stringify({
        client_name: 'Atlas', redirect_uris: redirectUri,
        scopes: FEDIZEN_API_SCOPE, website: new URL(redirectUri).origin,
      }),
      signal: AbortSignal.timeout(10000),
      redirect: 'manual',
      cache: 'no-store',
    });
  } catch (e) {
    throw new FedizenConnectError('registration-network', undefined, transportDetail(e));
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new FedizenConnectError('registration-http', response.status);
  }
  let app: ReturnType<typeof parseFedizenOAuthApp>;
  try { app = parseFedizenOAuthApp(await readBoundedFedizenJson(response, 32768)); }
  catch { throw new FedizenConnectError('registration-response'); }
  if (!app) throw new FedizenConnectError('registration-response');
  return app;
}

async function appFor(redirectUri: string) {
  const db = await admin().catch(() => { throw new FedizenConnectError('storage'); });
  // An app registered for fewer scopes can't be granted more, so the scopes it was registered with are kept
  // and a new app is registered when Atlas asks for different ones (migration 0004).
  const lookup = await db.from('fedizen_oauth_apps').select('client_id, client_secret, scopes').eq('redirect_uri', redirectUri).maybeSingle();
  // Until migration 0004 adds `scopes` (Postgres 42703, undefined column), keep the existing registration as-is:
  // connecting still works, and group joins ask to reconnect once the column exists.
  const legacy = lookup.error?.code === '42703';
  const { data, error: lookupError } = legacy
    ? await db.from('fedizen_oauth_apps').select('client_id, client_secret').eq('redirect_uri', redirectUri).maybeSingle()
    : lookup;
  if (lookupError) throw new FedizenConnectError('storage');
  if (data && (legacy || (data as { scopes?: string }).scopes === FEDIZEN_API_SCOPE)) {
    const stored = parseFedizenOAuthApp(data);
    if (!stored) throw new FedizenConnectError('storage');
    return stored;
  }
  const registered = await registerFedizenOAuthApp(redirectUri);
  const { error: registrationError } = await db.from('fedizen_oauth_apps').upsert(
    legacy ? { redirect_uri: redirectUri, ...registered } : { redirect_uri: redirectUri, ...registered, scopes: FEDIZEN_API_SCOPE },
  );
  if (registrationError) throw new FedizenConnectError('storage');
  return registered;
}

export async function startConnect(userId: string, redirectUri: string, sessionId: unknown) {
  const scope = requestedIngestionScope(ingestionConsentFor(userId, process.env));
  if (!scope) throw new FedizenConnectError('storage');
  const state = random(24); const verifier = random(48);
  const stateKey = await fedizenOAuthStateKey('connect', userId, sessionId, state);
  if (!stateKey || !validFedizenOAuthCallback(redirectUri, 'connect')) throw new FedizenConnectError('storage');
  const app = await appFor(redirectUri);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const db = await admin().catch(() => { throw new FedizenConnectError('storage'); });
  const { error: clearError } = await db.from('fedizen_oauth_states').delete().eq('user_id', userId).like('redirect_uri', fedizenOAuthStatePattern('connect'));
  if (clearError) throw new FedizenConnectError('storage');
  const { error: insertError } = await db.from('fedizen_oauth_states').insert({ state: stateKey, user_id: userId, code_verifier: verifier, redirect_uri: redirectUri });
  if (insertError) throw new FedizenConnectError('storage');
  const q = new URLSearchParams({ client_id: app.client_id, redirect_uri: redirectUri, response_type: 'code', scope, state, code_challenge: challenge, code_challenge_method: 'S256' });
  return `${FEDIZEN}/oauth/authorize?${q}`;
}

/** Consume exactly one authorization state belonging to the authenticated user.
 * The DELETE + RETURNING is a single database operation: no cross-user
 * deletion (IDOR) and no replay race between two callbacks. */
export async function consumeOAuthState(
  db: Awaited<ReturnType<typeof admin>>, userId: string, sessionId: unknown, state: string, purpose: FedizenOAuthPurpose = 'connect',
) {
  const stateKey = await fedizenOAuthStateKey(purpose, userId, sessionId, state);
  if (!stateKey) return null;
  const { data, error } = await db.from('fedizen_oauth_states')
    .delete().eq('state', stateKey).eq('user_id', userId)
    .like('redirect_uri', fedizenOAuthStatePattern(purpose)).select('*').maybeSingle();
  if (error) throw new Error('Could not atomically consume Fedizen authorization state.');
  return data && validFedizenOAuthCallback(data.redirect_uri, purpose) ? data : null;
}


/**
 * Validate a delegated read grant before it is stored against an Atlas account.
 * The token endpoint may omit `scope`; if present it must include the requested
 * broad read grant. A successful verify_credentials read confirms the token
 * corresponds to a real Fedizen account, not that every API scope is available.
 */
export function parseFedizenReadGrant(payload: unknown): { access_token: string; scope: string } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const token = (payload as Record<string, unknown>).access_token;
  const scope = (payload as Record<string, unknown>).scope;
  if (typeof token !== 'string' || !token.trim() || token.length > 8192 || /[\r\n]/.test(token)) return null;
  // Atlas asks for "read write follow". Reading is required; whatever else Fedizen granted is stored as granted,
  // and each write checks for its own scope (an older read-only grant reconnects before joining a group).
  if (scope !== undefined && (typeof scope !== 'string' || scope.length > 512 ||
    !scope.split(/\s+/).includes('read'))) return null;
  return { access_token: token, scope: typeof scope === 'string' ? scope : FEDIZEN_API_SCOPE };
}

export function parseFedizenAccount(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const account = payload as Record<string, unknown>;
  // Account identity MUST be present before a grant can be associated with a
  // local Atlas account. Do not persist an unverified anonymous bearer.
  return typeof account.id === 'string' && account.id.length > 0 &&
    typeof account.acct === 'string' && account.acct.length > 0 &&
    account.acct.length <= 320 && !/[\s\r\n]/.test(account.acct)
    ? account.acct : null;
}

async function readVerifiedFedizenPayload(token: string, fetcher: typeof fetch): Promise<unknown | null> {
  // OAuth redemption has not yet registered this bearer in the owner cache.
  // Do not use tokenFor here. Existing owner reads carry the original scope;
  // both paths must participate in the same upstream priority budget.
  const scope = (await import('./owner-read-dispatch.server')).currentOwnerReadDispatch();
  const account = await accountKey(token);
  if (scope && (scope.account !== account || !scope.active())) return null;
  const allowed = () => (!scope || scope.active()) && waitLeft(account) <= 0 && !fedizenInstanceBudget.isCoolingDown();
  const refused = () => {
    fedizenReadMetrics.recordRefusal(!scope || scope.active() ? (waitLeft(account) > 0 || fedizenInstanceBudget.isCoolingDown() ? 'cooldown' : 'capacity') : 'stale');
    return null;
  };
  // Share the reserved essential-read concurrency pool with complete moderation.
  // No independent identity queue or unlimited OAuth verification sockets.
  return fedizenReadBudget.schedule<unknown | null>(account, 'moderation', async () => {
  const reservation = await reserveFedizenBudget('rest', 'priority', fedizenInstanceBudget);
  if (!reservation) { fedizenReadMetrics.recordRefusal('budget', Date.now(), 'priority'); return null; }
  try {
    if (scope && !(await scope.mayDispatch())) { fedizenReadMetrics.recordRefusal('stale'); return null; }
    if (!allowed()) return refused();
    reservation.commit();
    const started = Date.now();
    void import('./fedizen-request-stages.server').then(m => m.watchFedizenRequests());
    noteFetch();
    let response: Response;
    try { response = await fetcher(`${FEDIZEN}/api/v1/accounts/verify_credentials`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
      signal: AbortSignal.timeout(10000),
      redirect: 'manual',
      cache: 'no-store',
    }); } catch {
      fedizenReadMetrics.record('/api/v1/accounts/verify_credentials', 0, Date.now() - started);
      return null;
    }
    fedizenReadMetrics.record('/api/v1/accounts/verify_credentials', response.status, Date.now() - started);
    if (response.status === 429) await noteSharedFedizenRateLimited('rest', noteRateLimited(account, response.headers.get('retry-after')), fedizenInstanceBudget);
    if (!response.ok || (scope && !scope.active())) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const payload = await readBoundedFedizenJson(response, 16384);
    return scope && !scope.active() ? null : payload;
  } catch {
    return null;
  } finally { reservation.cancel(); }
  }, refused, allowed);
}

/** Verify the delegated grant's own account, preserving the original handle
 * representation used when the connection was first persisted. */
export async function verifyFedizenReadGrant(
  token: string,
  fetcher: typeof fetch = fetch,
  expectedSubject?: string,
): Promise<string | null> {
  const payload = await readVerifiedFedizenPayload(token, fetcher);
  if (expectedSubject !== undefined && (!expectedSubject || (payload as { id?: unknown } | null)?.id !== expectedSubject)) return null;
  return parseFedizenAccount(payload);
}

/** UI-safe fields only, sourced directly from the authenticated social provider. */
export async function readVerifiedFedizenViewer(
  token: string,
  fetcher: typeof fetch = fetch,
) {
  const payload = await readVerifiedFedizenPayload(token, fetcher);
  if (!parseFedizenAccount(payload)) return null;
  const { parseFedizenViewer } = await import('./fedizen-viewer');
  return parseFedizenViewer(payload);
}

/**
 * Single-attempt authorization-code redemption. A timeout is ambiguous, so
 * never automatically replay a code or send its verifier/secret to redirects.
 */
export async function redeemFedizenReadCode(
  code: string,
  redirectUri: string,
  codeVerifier: string,
  app: { client_id: string; client_secret: string },
  fetcher: typeof fetch = fetch,
): Promise<
  | { kind: 'ok'; grant: { access_token: string; scope: string } }
  | { kind: 'rejected' | 'invalid' | 'unavailable' }
> {
  let response: Response;
  try {
    response = await fetcher(`${FEDIZEN}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: redirectUri,
        client_id: app.client_id, client_secret: app.client_secret,
        code_verifier: codeVerifier,
      }),
      signal: AbortSignal.timeout(10000),
      redirect: 'manual',
      cache: 'no-store',
    });
  } catch {
    return { kind: 'unavailable' };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { kind: 'rejected' };
  }
  try {
    const payload = await readBoundedFedizenJson(response, 32768);
    const grant = parseFedizenReadGrant(payload);
    return grant ? { kind: 'ok', grant } : { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
}

export async function finishConnect(userId: string, code: string, state: string, sessionId: unknown) {
  const db = await admin();
  const st = await consumeOAuthState(db, userId, sessionId, state);
  const age = st ? Date.now() - new Date(st.created_at).getTime() : NaN;
  if (!st || !Number.isFinite(age) || age < 0 || age > 15 * 60_000) return { ok: false as const, error: 'This connection link expired. Please try again.' };
  // Qualify exact subject binding on acceptance deployments before rollout.
  // Resolve server-owned identity before redeeming a single-use provider code.
  let expectedSubject: string | undefined;
  if (process.env['ATLAS_FEDIZEN_ACCEPTANCE_PROBES'] === 'enabled') {
    const { signedInBonfireSubject } = await import('./bonfire-subject.server');
    const subject = await signedInBonfireSubject(userId).catch(() => null);
    if (!subject) return { ok: false as const, error: 'Could not verify your Bonfire sign-in. Start again.' };
    expectedSubject = subject;
  }
  const app = await appFor(st.redirect_uri);
  const exchange = await redeemFedizenReadCode(code, st.redirect_uri, st.code_verifier, app);
  if (exchange.kind !== 'ok') {
    return {
      ok: false as const,
      error: exchange.kind === 'rejected' ? 'Fedizen didn’t accept the connection. Please try again.' :
        exchange.kind === 'invalid' ? 'Fedizen returned an invalid authorization response. Connect again.' :
        'Fedizen could not complete the connection. Please try again.',
    };
  }
  const { grant } = exchange;
  const handle = await verifyFedizenReadGrant(grant.access_token, fetch, expectedSubject);
  if (!handle) return { ok: false as const, error: 'Fedizen could not verify the connected account. Connect again.' };
  if (!ingestionConsentMatches(ingestionConsentFor(userId, process.env), handle, grant.scope))
    return { ok: false as const, error: 'The designated ingestion connection requires the configured account and an explicitly read-only grant.' };
  // A delayed callback must not commit after its verified Atlas session has ended.
  // This is a fresh request-session check, not cross-database linearizability.
  const requestSession = capturedRequestSession(userId);
  if (!requestSession || !(await requestSession()))
    return { ok: false as const, error: 'Your sign-in session changed. Start again.' };
  // Lock this owner's grant before any storage lookup or upsert. Previous
  // handlers may hold an old bearer even after their 15-second cache entry
  // expired. They must not dispatch while we replace the connection.
  const endChange = beginConnectionChange(userId, true);
  try {
    await forgetConnection(userId);
    const previousGrant = await connectionFor(db, userId);
    if (previousGrant?.access_token) retireAccountGrant(await accountKey(previousGrant.access_token));
    // A new *user-consented* OAuth callback must advance the durable grant
    // generation even when the issuer returns the IDENTICAL bearer, handle
    // and scopes. Do not rely solely on trigger installation order: the
    // earlier Phase 10 device-cache migration rotates only on changed token,
    // scope or handle, while the later v2 CAS migration rotates on every
    // update. An explicit generation makes either trigger ordering safe.
    // The value is a non-secret version, never a bearer or client identity.
    const row = {
      user_id: userId, access_token: grant.access_token,
      scope: grant.scope, account_handle: handle,
      cache_generation: crypto.randomUUID(),
    };
    // Remember the issuing app so Disconnect can revoke with it (migration 0005); without the column, save as before.
    let { error: saveError } = await db.from('fedizen_connections').upsert({ ...row, client_id: app.client_id });
    if (saveError?.code === '42703') ({ error: saveError } = await db.from('fedizen_connections').upsert(row));
    await forgetConnection(userId);
    if (saveError) throw new Error('Could not save Fedizen connection.');
    // A previously retired hash can be reactivated ONLY by this completed
    // owner-consented OAuth exchange and durable DB upsert.
    const nextKey = await accountKey(grant.access_token);
    activateAccountGrantAfterConnect(nextKey);
    // Capacity was reserved before the DB upsert; no valid grant is evicted.
    if (!rememberOwnerGrant(userId, nextKey)) throw new Error('Fedizen connection capacity exceeded.');
    return { ok: true as const };
  } finally {
    endChange();
  }
}

export async function connectionFor(
  db: Awaited<ReturnType<typeof admin>>,
  userId: string,
) {
  const { data, error } = await db.from('fedizen_connections')
    .select('access_token, account_handle, scope, cache_generation').eq('user_id', userId).maybeSingle();
  if (error) throw new Error('Could not read Fedizen connection.');
  return data;
}

/**
 * The person's Fedizen connection, kept for CONNECTION_MS: every server function needs it, and a page asks for
 * several at once (Home, For You, notifications, circles…), each of which used to read it from Supabase again. Only
 * in this server's memory, never shared between people, and forgotten at once when the person connects or
 * disconnects here (forgetConnection). On other replicas, a cached token can remain
 * for up to CONNECTION_MS even after PostgreSQL deletion; remote OAuth
 * revocation and the separate durable-grant witness must be treated as
 * independent controls. Never claim this cache is cross-replica safe (#325).
 */
const CONNECTION_MS = 15_000;
type ConnectionValue = Awaited<ReturnType<typeof connectionFor>>;
type ConnectionEntry = { until: number; value: Promise<ConnectionValue>; resolved?: ConnectionValue };
const connections = new Map<string, ConnectionEntry>();
/**
 * Connection changes are serialized per owner in this process, not across
 * owners. Preserve the last observed bearer hash beyond the 15-second
 * Supabase cache TTL: a late-start handler can still hold the old token.
 * Never evict an existing ACTIVE owner merely to admit another user. When
 * capacity is reached, reject new owner admission (fail closed) until the
 * process is rescaled with a distributed authority/lease implementation.
 */
const changingConnections = new Set<string>();
const ownerGrantKeys = new Map<string, string>();
const OWNER_GRANT_LIMIT = 5_000;
export function hasOwnerGrantCapacity(keys: ReadonlyMap<string, string>, userId: string, limit = OWNER_GRANT_LIMIT): boolean {
  return keys.has(userId) || keys.size < limit;
}
/** Server-only owner-grant ledger; exported for deterministic race tests. */
export function rememberOwnerGrant(userId: string, key: string): boolean {
  if (!hasOwnerGrantCapacity(ownerGrantKeys, userId)) return false;
  const old = ownerGrantKeys.get(userId);
  if (old && old !== key) retireAccountGrant(old);
  ownerGrantKeys.delete(userId);
  ownerGrantKeys.set(userId, key);
  return true;
}
/** Server-only local transaction fence; never called with browser-owned identity. */
export function beginConnectionChange(userId: string, reserveNewOwner = false): () => void {
  if (changingConnections.has(userId)) throw new Error('Fedizen connection change already in progress.');
  if (reserveNewOwner && !hasOwnerGrantCapacity(ownerGrantKeys, userId)) {
    throw new Error('Fedizen connection capacity exceeded.');
  }
  changingConnections.add(userId);
  // Reserve a slot through OAuth's DB upsert; a concurrent owner may not
  // exhaust capacity after consent but before the grant is tracked.
  if (reserveNewOwner && !ownerGrantKeys.has(userId)) ownerGrantKeys.set(userId, '');
  const knownKey = ownerGrantKeys.get(userId);
  if (knownKey) retireAccountGrant(knownKey);
  connections.delete(userId);
  forgetModeration(userId);
  // Stop live frames synchronously before any awaited owner-grant mutation.
  localOwnerConnectionChanged(userId);
  return () => {
    if (ownerGrantKeys.get(userId) === '') ownerGrantKeys.delete(userId);
    connections.delete(userId);
    changingConnections.delete(userId);
  };
}
export async function tokenFor(userId: string) {
  if (changingConnections.has(userId)) return null;
  // Capacity is not the same as "disconnected"; surface a server error rather
  // than misreporting a valid grant as absent. Existing owners stay admitted.
  if (!hasOwnerGrantCapacity(ownerGrantKeys, userId)) {
    throw new Error('Fedizen owner grant admission capacity exceeded.');
  }
  const hit = connections.get(userId);
  if (hit && hit.until > Date.now()) {
    const cached = await hit.value;
    return !changingConnections.has(userId) && connections.get(userId) === hit ? cached : null;
  }
  // A Supabase lookup may complete after disconnect/reconnect has evicted
  // this entry. Returning that late grant would let new requests use a
  // revoked connection even if the cache had already been invalidated.
  const entry: ConnectionEntry = { until: Date.now() + CONNECTION_MS, value: Promise.resolve(null) };
  const value = admin().then(db => connectionFor(db, userId)).then(async conn => {
    if (changingConnections.has(userId) || connections.get(userId) !== entry) return null;
    if (conn?.access_token) {
      const key = await accountKey(conn.access_token);
      // A stale DB response, even when its row still exists because deletion
      // failed, cannot unretire a bearer without a fresh OAuth reconnect.
      if (changingConnections.has(userId) || connections.get(userId) !== entry) return null;
      if (!validateAccountGrant(key) || !rememberOwnerGrant(userId, key)) return null;
    }
    entry.resolved = conn;
    return conn;
  });
  entry.value = value;
  connections.set(userId, entry);
  if (connections.size > 1000) connections.delete(connections.keys().next().value!);
  // A failed read isn't cached. Failed lookups never authorize a session.
  value.catch(() => { if (connections.get(userId) === entry) connections.delete(userId); });
  return value;
}
/** Only an actual settled, current database absence may be presented as disconnected.
 * tokenFor intentionally also returns null during eviction, retirement and an
 * in-flight connection change. These unknown states cannot authorize a read,
 * but neither do they prove the durable grant has disappeared. */
export function confirmedFedizenConnectionAbsence(entry: Pick<ConnectionEntry, 'until' | 'resolved'> | undefined, changing: boolean, now = Date.now()): boolean {
  return !changing && !!entry && entry.until > now && entry.resolved === null;
}
export function fedizenConnectionUnavailable(): never {
  throw new Error('Fedizen connection temporarily unavailable.');
}
export async function tokenForObservedConnection(userId: string): Promise<ConnectionValue> {
  const conn = await tokenFor(userId);
  if (conn) return conn;
  if (confirmedFedizenConnectionAbsence(connections.get(userId), changingConnections.has(userId))) return null;
  return fedizenConnectionUnavailable();
}
/** The Fedizen handle linked to this access token, from the connections read lately (tokenFor); null when unknown.
 *  For checks that an answer is this account's own (bonfire-status-batch.server.ts). Never the token itself. */
export function linkedHandleOf(accessToken: string): string | null {
  for (const entry of connections.values()) {
    if (entry.until > Date.now() && entry.resolved?.access_token === accessToken) return entry.resolved.account_handle ?? null;
  }
  return null;
}
/** When a read of this kind could be sent again, in ms (0: now): for telling a page when to try again after a refusal. */
export function fedizenRoomIn(kind: 'ordinary' | 'priority' = 'ordinary'): number {
  return fedizenInstanceBudget.roomIn(kind);
}
/** The connection changed (connected, reconnected, disconnected). */
export async function forgetConnection(userId: string): Promise<void> {
  const previous = connections.get(userId);
  connections.delete(userId);
  // Discard moderation state before the first await, including all pending
  // snapshots. An unresolved prior tokenFor now resolves NULL after eviction
  // and cannot start any new GET with its old access token.
  forgetModeration(userId);
  // The optional live transports subscribe without an awaited import: a
  // failed stream module cannot interrupt canonical PostgreSQL withdrawal.
  localOwnerConnectionChanged(userId);
  // Await invalidation only for a resolved prior grant; never wait on a
  // Supabase lookup that could stall indefinitely. The caller must await
  // this hash and epoch fence before completing reconnect/disconnect.
  if (previous?.resolved?.access_token) {
    retireAccountGrant(await accountKey(previous.resolved.access_token));
  }
}

/**
 * Asks Fedizen to revoke a token (RFC 7009: POST /oauth/revoke with the issuing client's credentials; Bonfire serves
 * it through Boruta, bonfire_open_id lib/web/routes.ex), trying the given registrations in order until one is
 * accepted. Best-effort: true once Fedizen confirms.
 */
const MAX_REVOKE_APPS = 4;
const REVOKE_TOTAL_MS = 12_000;
export async function revokeFedizenToken(
  token: string,
  apps: { client_id: string; client_secret: string }[],
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  // Legacy grants without a recorded issuing client are tried against at
  // most four registrations. The entire operation is bounded: a disconnected
  // Atlas owner must not wait indefinitely for an unreachable provider.
  const started = Date.now();
  for (const app of apps.slice(0, MAX_REVOKE_APPS)) {
    const remainingMs = REVOKE_TOTAL_MS - (Date.now() - started);
    if (remainingMs <= 0) break;
    try {
      const response = await fetcher(`${FEDIZEN}/oauth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
        body: new URLSearchParams({ token, token_type_hint: 'access_token', client_id: app.client_id, client_secret: app.client_secret }),
        signal: AbortSignal.timeout(Math.max(1, Math.min(8_000, remainingMs))),
        redirect: 'manual',
        cache: 'no-store',
      });
      await response.body?.cancel().catch(() => {});
      if (response.ok) return true;
    } catch { /* try the next registration; the stored copy is deleted regardless */ }
  }
  return false;
}

type OAuthApp = { client_id: string; client_secret: string };
const parseApps = (rows: unknown[] | null) => (rows ?? []).map(parseFedizenOAuthApp).filter((a): a is OAuthApp => !!a);

/**
 * The registered OAuth client is recorded on new grants since migration 0005.
 * Older grants without that field may require a bounded issuer fallback.
 * Crucially, app-secret lookup now happens only AFTER the Atlas owner grant
 * has been atomically withdrawn. If the fallback misses the original issuer,
 * Atlas remains disconnected; revoke status reports false rather than
 * pretending that remote tokens were withdrawn.
 */
async function issuingApps(db: Awaited<ReturnType<typeof admin>>, clientId: string | null | undefined): Promise<OAuthApp[]> {
  // Undefined signals UNKNOWN metadata (read failure/malformed row). Never
  // turn uncertainty into a legacy fallback and try another OAuth client.
  if (clientId === undefined) return [];
  if (clientId !== null) {
    const { data, error } = await db.from('fedizen_oauth_apps')
      .select('client_id, client_secret').eq('client_id', clientId).limit(1);
    // A known issuer that no longer has credentials is unrevocable from
    // Atlas, not a license to try credentials for unrelated applications.
    return error ? [] : parseApps(data);
  }
  // Verified legacy connection with a literal null client_id: one bounded fallback
  // page. Do not scan all registered apps or make unbounded sequential revoke
  // attempts. The local grant is already gone even if none is the issuer.
  const { data, error } = await db.from('fedizen_oauth_apps')
    .select('client_id, client_secret')
    .order('created_at', { ascending: false }).range(0, MAX_REVOKE_APPS - 1);
  return error ? [] : parseApps(data).slice(0, MAX_REVOKE_APPS);
}

/**
 * Disconnects Fedizen: withdraw Atlas's exact grant from PostgreSQL BEFORE
 * waiting for the external OAuth issuer. On another app replica a revoked
 * token can remain cached for 15 seconds; a slow or failed /oauth/revoke
 * must not extend the lifetime of the canonical connection row as well.
 * A provider revocation failure cannot restore the locally deleted grant.
 * The remaining cross-process cached-token delivery race is tracked in #325.
 */
export async function disconnect(userId: string, expectedConsentGeneration: string): Promise<{ revoked: boolean }> {
  // Reject an obviously stale browser request BEFORE retiring any live
  // process-local grant. Otherwise a delayed old tab's Disconnect can
  // permanently tombstone a newly reconnected same-bearer grant here even
  // though the versioned SQL CAS would correctly refuse its deletion.
  // This is a non-authorizing preflight; the later atomic CAS remains the
  // actual withdrawal boundary for concurrent cross-replica changes.
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!UUID.test(expectedConsentGeneration))
    throw new Error('Fedizen consent generation is unavailable.');
  // Failure to establish canonical authority is NOT permission to keep
  // using an old process-cached bearer. Retire locally, but never attempt a
  // remote revoke or report that a canonical SQL withdrawal succeeded.
  // A VERIFIED mismatch to a newer consent is different: do not poison it.
  const fenceUncertainLocalGrant = async () => {
    const endUncertainChange = beginConnectionChange(userId);
    try { await forgetConnection(userId); }
    finally { ownerGrantKeys.delete(userId); endUncertainChange(); }
  };
  let db: Awaited<ReturnType<typeof admin>>;
  try { db = await admin(); }
  catch {
    await fenceUncertainLocalGrant();
    throw new Error('Could not verify Fedizen consent generation.');
  }
  let observed: { cache_generation: string } | null;
  try {
    const { data, error } = await db.from('fedizen_connections')
      .select('cache_generation').eq('user_id', userId).maybeSingle();
    if (error) throw new Error('Owner grant authority unavailable');
    if (data && (typeof data.cache_generation !== 'string' || !UUID.test(data.cache_generation)))
      throw new Error('Owner consent generation invalid');
    observed = data;
  } catch {
    await fenceUncertainLocalGrant();
    throw new Error('Could not verify Fedizen consent generation.');
  }
  if (!observed) {
    // Canonical row is absent: retire the cached old grant on THIS replica
    // even though there is nothing left to withdraw in SQL.
    await fenceUncertainLocalGrant();
    return { revoked: false };
  }
  if (observed.cache_generation !== expectedConsentGeneration)
    throw new Error('Fedizen connection changed during disconnect.');

  // A genuine matching disconnect now fences this process immediately;
  // the final generation-bound SQL CAS protects against intervening changes.
  const endChange = beginConnectionChange(userId);
  try {
    await forgetConnection(userId);
    // Take bearer, issuing-client metadata and durable consent generation
    // from ONE owner-row read. Two separate reads can accidentally pair an
    // old bearer with a newly reconnected owner (including SAME bearer).
    // Missing/malformed schema must fail closed, never fall back to v1 CAS.
    const { data: conn, error: readError } = await db.from('fedizen_connections')
      .select('access_token, client_id, cache_generation')
      .eq('user_id', userId).maybeSingle();
    if (readError) throw new Error('Could not read Fedizen connection.');
    if (!conn) return { revoked: false };
    const generation = conn.cache_generation;
    if (typeof conn.access_token !== 'string' || !conn.access_token ||
        typeof generation !== 'string' || !UUID.test(generation)) {
      throw new Error('Fedizen consent generation is unavailable.');
    }
    // Bound to the consent generation that the owner actually observed in
    // their current Home. A delayed browser disconnect arriving AFTER a
    // separate tab/replica completed reconnection must NOT delete that new
    // consent merely because it reads the newer row on arrival.
    if (!UUID.test(expectedConsentGeneration) || generation !== expectedConsentGeneration)
      throw new Error('Fedizen connection changed during disconnect.');
    retireAccountGrant(await accountKey(conn.access_token));
    // A literal null is verified legacy issuer metadata; unknown/malformed
    // issuer metadata skips remote revoke AFTER successful local withdrawal.
    const clientId = conn.client_id === null ? null :
      typeof conn.client_id === 'string' && conn.client_id.length > 0
        ? conn.client_id : undefined;
    const { withdrawThenRevoke } = await import('./fedizen-disconnect-order');
    const revoked = await withdrawThenRevoke(async () => {
      // Atomic service-role SQL CAS: no bearer in URL parameters or logs.
      // Missing migration, DB failure or concurrent owner replacement
      // prevents external token revocation as well as false success.
      const { data, error } = await db.rpc('atlas_disconnect_fedizen_grant_generation', {
        p_user_id: userId,
        p_grant_sha256: await grantSha256(conn.access_token),
        p_generation: generation,
      });
      if (error) throw new Error('Could not disconnect Fedizen account.');
      if (data !== true) return false;
      // Fence THIS process immediately at successful withdrawal. The DB row
      // is already gone for other replicas, even if Fedizen then hangs.
      await forgetConnection(userId);
      retireAccountGrant(await accountKey(conn.access_token));
      return true;
    }, async () => {
      // OAuth issuer metadata is best effort, never the durable authority.
      // If its lookup fails after local CAS, the connection remains deleted
      // and the result reports upstream revocation as unconfirmed.
      const apps = await issuingApps(db, clientId).catch(() => [] as OAuthApp[]);
      if (!apps.length) return false;
      // A new consent can commit after old-grant withdrawal while the
      // issuer metadata lookup waits. Never revoke a token if a replacement
      // is now present, even if Fedizen unexpectedly reissued the same
      // bearer. A transient DB failure is uncertain, NOT permission to revoke.
      // This point-in-time check narrows the race but is not a distributed
      // transactional lease (#325).
      const { mayRevokeAfterWithdrawal } = await import('./fedizen-disconnect-order');
      const mayRevoke = await mayRevokeAfterWithdrawal(async () => {
        const { data, error } = await db.from('fedizen_connections')
          .select('user_id').eq('user_id', userId).limit(1).maybeSingle();
        if (error) throw new Error('Owner-grant status unavailable');
        return data !== null;
      });
      return mayRevoke ? revokeFedizenToken(conn.access_token, apps) : false;
    });
    return { revoked };
  } finally {
    // Keep the retirement tombstone (separate bounded table), but release
    // this owner's active-ledger slot: disconnect and any failed deletion
    // must not permanently consume admission capacity.
    ownerGrantKeys.delete(userId);
    // Never restore an old locally retired hash on a transient DB failure.
    // Only a newly authorized OAuth connection may activate it again.
    endChange();
  }
}

/** Server-side schema projection for each private endpoint Atlas reads.
 * Reject malformed nested objects instead of crashing the personal timeline,
 * and strip unknown fields before they reach UI normalizers. */
const account = z.object({
  id: z.string().max(64).nullish(),
  display_name: z.string().nullish(),
  username: z.string().nullish(),
  acct: z.string().nullish(),
  avatar: z.string().nullish(),
  // Preserve explicit opt-out from account discoverability for Spotlight.
  discoverable: z.boolean().nullish().catch(null),
  // The actor (Bonfire gives its id as `url`; Mastodon adds `uri`), so a name opens the profile in Atlas.
  url: z.string().max(2048).nullish().catch(null),
  uri: z.string().max(2048).nullish().catch(null),
});
const media = z.object({
  type: z.string().nullish(),
  url: z.string().nullish(),
  preview_url: z.string().nullish(),
  // For videos: Bonfire's copy may be a remote file, with its duration and frame size in meta.
  remote_url: z.string().max(2048).nullish().catch(null),
  description: z.string().max(1500).nullish().catch(null),
  meta: z.object({
    duration: z.union([z.number(), z.string().max(40)]).nullish().catch(null),
    original: z.object({ width: z.number().nullish(), height: z.number().nullish() }).partial().nullish().catch(null),
    // The preview's size (Mastodon: meta.small), used to reserve an image's space before it loads.
    small: z.object({ width: z.number().nullish(), height: z.number().nullish() }).partial().nullish().catch(null),
  }).partial().nullish().catch(null),
});
const pollSchema = z.object({
  id: z.string().min(1).max(64),
  expires_at: z.string().max(40).nullish().catch(null),
  expired: z.boolean().nullish().catch(null),
  multiple: z.boolean().nullish().catch(null),
  votes_count: z.number().int().min(0).nullish().catch(null),
  voters_count: z.number().int().min(0).nullish().catch(null),
  voted: z.boolean().nullish().catch(null),
  own_votes: z.array(z.number().int().min(0).max(100)).max(100).nullish().catch(null),
  options: z.array(z.object({ title: z.string().max(5000), votes_count: z.number().int().min(0).nullish().catch(null) })).max(100),
});
const status = z.object({
  id: z.string().min(1),
  url: z.string().nullish(),
  uri: z.string().nullish(),
  created_at: z.string().nullish(),
  content: z.string().nullish(),
  /** A titled post's title (Bonfire's non-standard `name`: Lemmy and PieFed posts, articles). */
  name: z.string().max(500).nullish().catch(null),
  account: account.nullish(),
  media_attachments: z.array(media).nullish(),
  /** The author marked the media sensitive: shown behind a veil. */
  sensitive: z.boolean().nullish().catch(null),
  bookmarked: z.boolean().nullish(),
  // Counts and the person's own reactions (Bonfire's status mapper fills all five); each fails on its own to null.
  replies_count: z.number().int().min(0).nullish().catch(null),
  reblogs_count: z.number().int().min(0).nullish().catch(null),
  favourites_count: z.number().int().min(0).nullish().catch(null),
  favourited: z.boolean().nullish().catch(null),
  reblogged: z.boolean().nullish().catch(null),
  visibility: z.enum(['public', 'unlisted', 'private', 'direct']).nullish().catch(null),
  /** The post this one replies to, shown above it in feeds (fetched from Fedizen as the reader may see it). */
  in_reply_to_id: z.string().max(64).nullish().catch(null),
  /** Whose post that is: a reply to the reader's own post is a reply to them (Activity's "replied to you"). */
  in_reply_to_account_id: z.string().max(64).nullish().catch(null),
  /** The link preview Bonfire builds for the post's first link (no `authors`: Atlas works those out itself). */
  // Each field fails on its own (to null), so one odd preview never empties a feed.
  card: z.object({
    url: z.string().max(2048).nullish().catch(null),
    title: z.string().max(500).nullish().catch(null),
    provider_name: z.string().max(200).nullish().catch(null),
    author_name: z.string().max(200).nullish().catch(null),
    author_url: z.string().max(2048).nullish().catch(null),
    description: z.string().max(1000).nullish().catch(null),
    image: z.string().max(2048).nullish().catch(null),
  }).nullish().catch(null),
  // What keyword filters read besides the text (each fails on its own to null).
  spoiler_text: z.string().max(1000).nullish().catch(null),
  tags: z.array(z.object({ name: z.string().max(100) })).max(50).nullish().catch(null),
  // Whom the post mentions, as Fedizen resolved them: "@name" in the text opens theirs in Atlas.
  mentions: z.array(z.object({ acct: z.string().max(320).nullish(), username: z.string().max(320).nullish() })).max(50).nullish().catch(null),
  // Mastodon Poll (Bonfire: bonfire_poll's Mappers.Poll): its options and counts, and whether the reader voted.
  poll: pollSchema.nullish().catch(null),
  // Its custom emoji (Mastodon CustomEmoji), drawn in its text by shortcode; https images only, checked again when read.
  emojis: z.array(z.object({ shortcode: z.string().max(64), url: z.string().max(2048), static_url: z.string().max(2048).nullish().catch(null) })).max(100).nullish().catch(null),
  /** When the author last edited it (Mastodon), for the "Edited" mark. */
  edited_at: z.string().max(40).nullish().catch(null),
  /** The language its author wrote it in (Mastodon: ISO 639), for translation. */
  language: z.string().max(35).nullish().catch(null),
  // Mastodon 4.5 quotes: { state, quoted_status }. Only the quoted post's own words, never deeper.
  quote: z.object({
    quoted_status: z.object({
      content: z.string().max(20_000).nullish().catch(null),
      spoiler_text: z.string().max(1000).nullish().catch(null),
      media_attachments: z.array(z.object({ description: z.string().max(1500).nullish().catch(null) })).max(20).nullish().catch(null),
    }).nullish().catch(null),
  }).nullish().catch(null),
});
// The REST client only reads one reblog level. Avoid unbounded recursion.
const timelineStatus = status.extend({ reblog: status.nullish() });
const notice = z.object({
  id: z.string().min(1),
  type: z.string().nullish(),
  created_at: z.string().nullish(),
  account: account.nullish(),
  status: timelineStatus.nullish(),
});
const homeSchema = z.array(timelineStatus).max(20);
/** Statuses where any one that doesn't fit is dropped, for long lists from many servers (a conversation). */
const tolerantStatuses = z.array(z.unknown()).max(4096).transform(list => list.flatMap(x => { const r = timelineStatus.safeParse(x); return r.success ? [r.data] : []; }));
const notificationsSchema = z.array(notice).max(20);
/** Mastodon 4.3 grouped notifications (Bonfire: SocialMastoAdapter.grouped_notifications, groups within a page). */
const groupedSchema = z.object({
  accounts: z.array(account.extend({ id: z.string().min(1).max(64) })).max(400).nullish().catch(null),
  statuses: z.array(timelineStatus).max(80).nullish().catch(null),
  notification_groups: z.array(z.object({
    group_key: z.string().min(1).max(200),
    notifications_count: z.number().int().nonnegative().nullish().catch(null),
    type: z.string().max(64).nullish(),
    latest_page_notification_at: z.string().max(64).nullish().catch(null),
    /** The newest notification in the group (a string; Mastodon's docs once showed a number), for read and unread. */
    most_recent_notification_id: z.union([z.string().max(64), z.number().int().nonnegative()]).nullish().catch(null),
    sample_account_ids: z.array(z.string().max(64)).max(400).nullish().catch(null),
    status_id: z.string().max(64).nullish().catch(null),
    /** Mastodon 4.6: the collection behind added_to_collection / collection_update; only its page URL is kept. */
    collection: z.object({ url: z.string().max(500).nullish().catch(null) }).nullish().catch(null),
  })).max(80),
});
/** Mastodon Markers: where the reader is in notifications and Home. Bonfire answers {} when there is none yet, and
 *  keeps Home's as a position its own web app resumes from too (bonfire_social markers.ex: last write wins). */
const marker = z.object({ last_read_id: z.string().max(64).nullish().catch(null), updated_at: z.string().max(64).nullish().catch(null) }).nullish().catch(null);
const markersSchema = z.object({ notifications: marker, home: marker });
/** Mastodon Relationship (Bonfire answers it for groups too; members follow their groups). */
const relationship = z.object({
  id: z.string().min(1).max(64),
  following: z.boolean().nullish(),
  requested: z.boolean().nullish(),
  // Whether the person blocks or mutes them, or blocks their server: replies read from another server honour these.
  blocking: z.boolean().nullish(),
  muting: z.boolean().nullish(),
  domain_blocking: z.boolean().nullish(),
});
const relationshipsSchema = z.array(relationship).max(40);
/** Mastodon Conversation (Bonfire v1.1.0-rc.1: bonfire_api_graphql masto_compatible_router, GET /conversations). */
const conversation = z.object({
  id: z.string().min(1),
  unread: z.boolean().nullish(),
  accounts: z.array(account).max(50).nullish(),
  last_status: status.nullish(),
});
const conversationsSchema = z.array(conversation).max(30);
/** Bookmarks (Bonfire: MastoTimelineController.bookmarks, the "bookmarks" feed), newest first. */
const bookmarksSchema = z.array(timelineStatus).max(40);
/** Mastodon Lists, which Bonfire serves from Circles (bonfire_boundaries MastoListController). */
const list = z.object({ id: z.string().min(1).max(64), title: z.string().max(200).nullish() });
const listsSchema = z.array(list).max(200);
const accountsSchema = z.array(account.extend({ id: z.string().min(1).max(64) })).max(80);
const listedAccount = account.extend({ id: z.string().min(1).max(64) });
/**
 * Follow requests: Bonfire (rc.1, GraphQLMasto.Adapter.list_follow_requests) ignores `limit` and returns every pending
 * request, so the list can be any length (the byte cap still bounds it); an entry Atlas can't read is left out rather
 * than failing the whole list.
 */
const followRequestsSchema = z.array(z.unknown()).max(10_000)
  .transform(items => items.flatMap(i => { const a = listedAccount.safeParse(i); return a.success ? [a.data] : []; }));
/**
 * Blocked and muted people: Bonfire (rc.1) returns the whole list whatever `limit` asks (seen live: more than 80 came
 * back for limit=80 and failed the bounded schema), so these take every entry, as follow requests do. Settings shows
 * the whole list, and Muted needs every block to leave blocked people out.
 */
// Existing Blocked/Muted settings intentionally tolerate malformed single
// accounts, so the user can still manage the rest. Discovery needs a STRICT
// separate view; never use a tolerant list for personalized recommendation.
const moderationListSchema = followRequestsSchema;
const completeModerationSchema = z.array(listedAccount.extend({
  acct: z.string().min(1).max(320),
})).max(10_000);

const ID = '[A-Za-z0-9_-]{1,64}';
/** A hashtag, percent-encoded (letters in any script arrive as %XX). */
// A followed tag's name is at most 100 characters; percent-encoded, a 4-byte UTF-8 character takes 12.
const TAG = '[A-Za-z0-9_%]{1,1200}';
const followedTagsSchema = z.array(z.object({ name: z.string().min(1).max(100) })).max(200);
/** Every private read Atlas makes, each with the schema its answer must match. Anything else is refused. */
const ACCT = '[A-Za-z0-9_.%-]{1,64}(%40[A-Za-z0-9.-]{1,253})?';
const instanceSchema = z.object({
  configuration: z.object({
    statuses: z.object({ max_characters: z.number().int().positive().nullish().catch(null) }).partial().nullish().catch(null),
    media_attachments: z.object({
      image_size_limit: z.number().positive().nullish().catch(null),
      video_size_limit: z.number().positive().nullish().catch(null),
    }).partial().nullish().catch(null),
    translation: z.object({ enabled: z.boolean().nullish().catch(null) }).partial().nullish().catch(null),
  }).partial().nullish().catch(null),
});
const READS: { match: RegExp; schema: z.ZodType<unknown> ; single?: true }[] = [
  { match: /^\/api\/v1\/timelines\/home\?limit=20$/, schema: homeSchema },
  // The public federated timeline is not anonymous on Fedizen (live: 401).
  // Read with this user's grant only, then explicitly retain PUBLIC items for
  // Spotlight. Never expose an unlisted/private/DM item through discovery.
  { match: /^\/api\/v1\/timelines\/public\?limit=20$/, schema: homeSchema },
  // Fedizen-local PUBLIC discovery only; isolated to the authenticated owner
  // because the deployed public route may reject anonymous callers.
  { match: /^\/api\/v1\/timelines\/local\?limit=20$/, schema: homeSchema },
  // Older pages of Local, as the person reads it in Feeds (Bonfire: MastoTimelineController.local).
  { match: /^\/api\/v1\/timelines\/local\?limit=20&max_id=[A-Za-z0-9_\-.~=%]{1,512}$/, schema: homeSchema },
  // Exactly one optional older public page for owner-bound Spotlight sampling.
  // Never accept an arbitrary URL, hostname, cursor length or private feed.
  { match: /^\/api\/v1\/timelines\/public\?limit=20&max_id=[A-Za-z0-9_\-.~=%]{1,512}$/, schema: homeSchema },
  // The next (older) page of Home, from the cursor Fedizen's Link header gave (rel="next", max_id).
  { match: /^\/api\/v1\/timelines\/home\?limit=20&max_id=[A-Za-z0-9_\-.~=%]{1,512}$/, schema: homeSchema },
  { match: /^\/api\/v1\/notifications\?limit=20$/, schema: notificationsSchema },
  // Grouped notifications for Activity: all of them, or one tab's kinds (Replies: mention, status, quote; Follows:
  // follow, follow_request), then older pages.
  { match: /^\/api\/v2\/notifications\?limit=40(&types%5B%5D=(mention|status|quote|follow|follow_request)){0,5}(&max_id=[A-Za-z0-9_\-.~=%]{1,512})?$/, schema: groupedSchema, single: true },
  // Where the reader stopped reading notifications (Mastodon markers; Bonfire: MarkersController over its Seen edges).
  { match: /^\/api\/v1\/markers\?timeline%5B%5D=notifications$/, schema: markersSchema, single: true },
  // Where the reader is in Home, kept on Fedizen so another device (or Fedizen's own web app) opens there.
  { match: /^\/api\/v1\/markers\?timeline%5B%5D=home$/, schema: markersSchema, single: true },
  { match: /^\/api\/v1\/conversations\?limit=30$/, schema: conversationsSchema },
  { match: new RegExp(`^/api/v1/accounts/relationships\\?id%5B%5D=${ID}(&id%5B%5D=${ID}){0,39}$`), schema: relationshipsSchema },
  { match: /^\/api\/v1\/bookmarks\?limit=40$/, schema: bookmarksSchema },
  { match: /^\/api\/v1\/lists$/, schema: listsSchema },
  // People you block (Bonfire: MastoAccountController.blocks, people both ghosted and silenced). Instances aren't in it.
  { match: /^\/api\/v1\/blocks\?limit=80$/, schema: moderationListSchema },
  // Owner-bound complete-list pagination for Spotlight only. Always use the
  // same fixed host and bounded opaque cursor; no caller-supplied URL.
  { match: /^\/api\/v1\/blocks\?limit=80&max_id=[A-Za-z0-9_\-.~=%]{1,512}$/, schema: moderationListSchema },
  { match: new RegExp(`^/api/v1/lists/${ID}/accounts\\?limit=80$`), schema: accountsSchema },
  // Which of your circles someone is in (Bonfire circles_containing_subject).
  { match: new RegExp(`^/api/v1/accounts/${ID}/lists$`), schema: listsSchema },
  // Who the person follows, a page at a time (fedibuzz-follows.server.ts: which of them are FediBuzz relays).
  { match: new RegExp(`^/api/v1/accounts/${ID}/following\\?limit=80(&max_id=[A-Za-z0-9_\\-.~=%]{1,512})?$`), schema: accountsSchema },
  // One account by handle, to add someone to a circle. Answers a single Account, returned here as a one-item list.
  { match: new RegExp(`^/api/v1/accounts/lookup\\?acct=${ACCT}$`), schema: account.extend({ id: z.string().min(1).max(64) }), single: true },
  // People whose name or handle starts with what's typed after "@" in a reply (mention suggestions).
  { match: new RegExp(`^/api/v1/accounts/search\\?q=${ACCT}&limit=6$`), schema: z.array(account.extend({ id: z.string().min(1).max(64) })).max(40) },
  // For You: the hashtags you follow (Bonfire: MastoTagController.followed), and each one's timeline.
  // 200 is Bonfire's (and Mastodon's) maximum page: the Followed hashtags list in Settings reads one full page.
  { match: /^\/api\/v1\/followed_tags\?limit=(20|100|200)$/, schema: followedTagsSchema },
  // …then older pages of each, by the cursor Fedizen's Link header gave (For You, a hashtag's feed).
  { match: new RegExp(`^/api/v1/timelines/tag/${TAG}\\?limit=(10|20)(&max_id=[A-Za-z0-9_\\-.~=%]{1,512})?$`), schema: homeSchema },
  // A circle's timeline (Bonfire: MastoListController.list_timeline over Circles), for circles pinned to Feeds.
  { match: new RegExp(`^/api/v1/timelines/list/${ID}\\?limit=20(&max_id=[A-Za-z0-9_\\-.~=%]{1,512})?$`), schema: homeSchema },
  // What the server takes in a post: its upload size limits and length (Bonfire: InstanceAdapter), for the composer.
  { match: /^\/api\/v2\/instance$/, schema: instanceSchema, single: true },
  // One post, as the person sees it (their like, boost and bookmark, its counts): for group posts read publicly.
  { match: new RegExp(`^/api/v1/statuses/${ID}$`), schema: timelineStatus, single: true },
  // A post's conversation: the posts above it and every reply under it, as the reader may see them (Mastodon
  // StatusContext; Bonfire: SocialMastoAdapter.status_context over its reply tree). One odd post is left out rather
  // than failing the whole conversation.
  { match: new RegExp(`^/api/v1/statuses/${ID}/context$`), schema: z.object({ ancestors: tolerantStatuses, descendants: tolerantStatuses }), single: true },
  // People asking to follow you (a locked account approves each): Bonfire MastoAccountController.follow_requests.
  { match: /^\/api\/v1\/follow_requests\?limit=40$/, schema: followRequestsSchema },
  // A post's own text and content warning, to edit it (Mastodon: StatusSourcesController; Bonfire: status_source).
  { match: new RegExp(`^/api/v1/statuses/${ID}/source$`), schema: z.object({ id: z.string().max(64).nullish(), text: z.string().max(20_000), spoiler_text: z.string().max(1000).nullish().catch(null) }), single: true },
  // A poll's current counts and the reader's votes (Bonfire: MastoPollController.show).
  { match: new RegExp(`^/api/v1/polls/${ID}$`), schema: pollSchema, single: true },
  // Posts matching a search (Mastodon v2 search, statuses only; Bonfire: MastoSearchController). The query arrives
  // percent-encoded.
  { match: /^\/api\/v2\/search\?q=[A-Za-z0-9_.~%*'()!-]{1,2400}&type=statuses&limit=20$/, schema: z.object({ statuses: z.array(timelineStatus).max(40) }), single: true },
  // Explicit non-importing relay lookup; never allow resolve=true or extra query parameters.
  { match: /^\/api\/v2\/search\?q=[A-Za-z0-9_.~%*'()!-]{1,2400}&type=statuses&limit=20&resolve=false$/, schema: z.object({ statuses: z.array(timelineStatus).max(20) }), single: true },
  // Hashtags starting with what's typed after "#" in the composer (Mastodon v2 search, hashtags).
  { match: /^\/api\/v2\/search\?q=[A-Za-z0-9_%]{1,1200}&type=hashtags&limit=8$/, schema: z.object({ hashtags: z.array(z.object({ name: z.string().min(1).max(100) })).max(40) }), single: true },
  // People you mute (Bonfire: MastoAccountController.mutes).
  { match: /^\/api\/v1\/mutes\?limit=80$/, schema: moderationListSchema },
  { match: /^\/api\/v1\/mutes\?limit=80&max_id=[A-Za-z0-9_\-.~=%]{1,512}$/, schema: moderationListSchema },
  // Posts you liked, newest first (Bonfire: MastoTimelineController.favourites).
  { match: /^\/api\/v1\/favourites\?limit=40$/, schema: bookmarksSchema },
  // Who liked or boosted a post.
  { match: new RegExp(`^/api/v1/statuses/${ID}/(favourited_by|reblogged_by)\\?limit=40$`), schema: accountsSchema },
  // Someone's posts as Fedizen has them, newest first, then older pages by the Link header's cursor (Bonfire:
  // MastoTimelineController.user_statuses over the user_activities feed), so a profile's posts can be acted on.
  { match: new RegExp(`^/api/v1/accounts/${ID}/statuses\\?limit=20(&max_id=[A-Za-z0-9_\\-.~=%]{1,512})?$`), schema: homeSchema },
  // Your own recent posts, without boosts: the hashtags you used lately come first in the composer's suggestions.
  { match: new RegExp(`^/api/v1/accounts/${ID}/statuses\\?limit=40&exclude_reblogs=true$`), schema: homeSchema },
];

/** A status from Fedizen's live stream, checked like any timeline read (live.server.ts); null when it doesn't fit. */
export function liveStatus(raw: unknown): unknown | null {
  const r = timelineStatus.safeParse(raw);
  return r.success ? r.data : null;
}

const MAX_PRIVATE_READ_BYTES = 2 * 1024 * 1024;

/** A page cursor from a Link header (Bonfire's are opaque Paginator cursors, "g3…"; Mastodon's are ids). */
export const PAGE_CURSOR = /^[A-Za-z0-9_\-.~=%]{1,512}$/;

/**
 * The next (older) and previous (newer) page cursors from a Mastodon-style Link header, taken only from links on
 * Fedizen itself (max_id for rel="next", min_id for rel="prev"), and only when they look like cursors.
 */
export function pageCursors(link: string | null): { next?: string; prev?: string } {
  const out: { next?: string; prev?: string } = {};
  if (!link || link.length > 8192) return out;
  for (const part of link.split(',')) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="?(next|prev)"?/);
    if (!m) continue;
    let u: URL;
    try { u = new URL(m[1]); } catch { continue; }
    if (u.origin !== FEDIZEN) continue;
    const v = u.searchParams.get(m[2] === 'next' ? 'max_id' : 'min_id');
    if (v && PAGE_CURSOR.test(encodeURIComponent(v))) out[m[2] as 'next' | 'prev'] = v;
  }
  return out;
}

/** Why a private read gave nothing back: Fedizen refused it (its status), sent something unreadable, or sent JSON in a
 *  shape Atlas doesn't accept. Never carries the response itself. */
export type FedizenReadFailure = 'unreachable' | 'refused' | 'unreadable' | 'mismatch';

/**
 * Logging must never include an account, status, group, list, tag or search
 * value. IDs are not reliably numeric: "alice" is just as sensitive as
 * "01JABC...". Whitelist structural segments by their exact POSITION,
 * rather than retaining all alphabetic path components.
 *
 * The path must first pass the private READS allowlist. Unknown shapes are
 * still fully redacted, and every query string (including cursors) is lost.
 */
const LOG_ROOTS = new Set([
  'accounts', 'statuses', 'timelines', 'notifications', 'blocks', 'mutes',
  'bookmarks', 'favourites', 'conversations', 'markers', 'lists',
  'follow_requests', 'followed_tags', 'tags', 'polls', 'search',
  'instance', 'filters', 'groups', 'grouped_notifications',
]);
const LOG_TIMELINES = new Set(['home', 'public', 'local', 'tag', 'list']);
const LOG_ACCOUNT_ACTIONS = new Set(['lookup', 'relationships', 'verify_credentials']);
const LOG_ACCOUNT_SUBROUTES = new Set(['statuses', 'following', 'followers', 'featured_tags']);
const LOG_STATUS_SUBROUTES = new Set(['context', 'favourited_by', 'reblogged_by', 'history']);
export function readRoute(path: string): string {
  const parts = path.split('?')[0].split('/');
  return parts.map((segment, i) => {
    if (!segment) return segment;
    if (i === 1 && segment === 'api') return segment;
    if (i === 2 && /^(?:v1|v2|v1-bonfire)$/.test(segment)) return segment;
    if (i === 3 && LOG_ROOTS.has(segment)) return segment;
    if (i === 4 && parts[3] === 'timelines' && LOG_TIMELINES.has(segment)) return segment;
    if (i === 4 && parts.length === 5 && parts[3] === 'accounts' && LOG_ACCOUNT_ACTIONS.has(segment)) return segment;
    if (i === 5 && parts[3] === 'accounts' && LOG_ACCOUNT_SUBROUTES.has(segment)) return segment;
    if (i === 5 && parts[3] === 'statuses' && LOG_STATUS_SUBROUTES.has(segment)) return segment;
    return ':x';
  }).join('/');
}

/** Where an answer's shape differed from Atlas's schema: field paths and zod issue codes, never values. */
export type FedizenReadIssue = { at: string; code: string };

type BudgetReadResult = Awaited<ReturnType<typeof sendRead>> & { localRefusal?: LocalReadRefusal; budgetClass?: BudgetClass };

export async function fedizenGet(token: string, path: string, opts: { requireCompleteModeration?: boolean; /** Work nobody is looking at (fedizen-instance-budget.ts `background`). */ background?: boolean; /** What the person just asked for and is waiting on (opening a conversation): may use the whole minute and wait longer for room. */ foreground?: boolean; /** Bypass retained status/microcache when proving public visibility. */ freshProvider?: boolean } = {}): Promise<{ status: number; data: unknown[]; next?: string; prev?: string; failure?: FedizenReadFailure; issues?: FedizenReadIssue[] }> {
  const read = READS.find(r => r.match.test(path));
  if (!read) throw new Error('Unsupported Fedizen read path.');
  // Fedizen's rate limit (fedizen-rate-limit.ts): wait it out rather than ask again; a post read moments ago is reused.
  void import('./fedizen-request-stages.server').then(m => m.watchFedizenRequests());
  const scope = (await import('./owner-read-dispatch.server')).currentOwnerReadDispatch();
  const account = await accountKey(token);
  if (scope && (scope.account !== account || !scope.active())) {
    fedizenReadMetrics.recordRefusal('stale');
    return { status: 401, data: [], failure: 'refused' };
  }
  if (!isUsableAccountGrant(account)) {
    fedizenReadMetrics.recordRefusal('stale');
    return { status: 401, data: [], failure: 'refused' };
  }
  const callerEpoch = accountReadEpoch(account);
  const strictModeration = !!opts.requireCompleteModeration && (path.startsWith('/api/v1/blocks?') || path.startsWith('/api/v1/mutes?'));
  // Reads must not create an unbounded collection of sleeping request
  // handlers during Retry-After; clients can try later. Writes retain
  // their separate bounded hold policy below. The one exception is a
  // strict block/mute read: failing it closes Spotlight and origin replies
  // until the hold ends, so a short hold (≤ 2 s) is waited out. These are
  // few (two lists per person, cached by moderation-cache) and bounded.
  if (strictModeration ? !(await holdForLimit(account, FEDIZEN_READ_BUDGET.moderationHoldMs)) : waitLeft(account) > 0) {
    fedizenReadMetrics.recordRefusal('cooldown');
    return { status: 429, data: [], failure: 'refused' };
  }
  const isStatus = STATUS_PATH.test(path);
  if (isStatus && !opts.freshProvider && !scope) {
    const hit = cachedStatus(account, path);
    if (hit !== undefined) return { status: 200, data: [hit] };
  }

  // The same read by this account moments ago, or one already on its way, is shared (fedizen-microcache.ts).
  const answer = await microcached<BudgetReadResult>(account, `${scope ? 'owner:' + scope.cachePartition + ' ' : ''}${opts.freshProvider ? 'provider-fresh ' : ''}${opts.requireCompleteModeration ? 'strict ' : ''}${path}`, opts.freshProvider ? 0 : reuseFor(path), () =>
    fedizenReadBudget.schedule<BudgetReadResult>(
      account,
      strictModeration ? 'moderation' : 'ordinary',
      async () => {
        // Fedizen's limit is 60 requests a minute for all of Atlas (fedizen-instance-budget.ts): a read with no
        // room left in it is refused here rather than sent to be refused there. Single posts are details.
        // While reads are paused (fedizen-breaker.ts) nothing is sent, so nothing is spent: otherwise the pause's
        // refused reads would fill the minute and keep the probe and the reads after it from going out.
        if (fedizenPaused()) return { status: 503, data: [], failure: 'unreachable' as const };
        const cls: BudgetClass = strictModeration || opts.foreground ? 'priority' : opts.background ? 'background' : isStatus ? 'detail' : 'ordinary';
        const reservation = await reserveFedizenBudget('rest', cls, fedizenInstanceBudget);
        if (!reservation) {
          return { status: 429, data: [], failure: 'refused' as const, localRefusal: 'budget' as const, budgetClass: cls };
        }
        try {
          // A write, disconnect or same-bearer OAuth reconnect can run while
          // admission waits. The ORIGINAL caller epoch must still be current.
          if (!isUsableAccountGrant(account) || !isCurrentReadEpoch(account, callerEpoch)) {
            return { status: 503, data: [], failure: 'unreachable' as const, localRefusal: 'stale' as const };
          }
          // A concurrent upstream 429 can arrive while this read is waiting.
          if (waitLeft(account) > 0 || fedizenInstanceBudget.isCoolingDown()) {
            return { status: 429, data: [], failure: 'refused' as const, localRefusal: 'cooldown' as const };
          }
          if (fedizenPaused()) return { status: 503, data: [], failure: 'unreachable' as const };
          // Recheck the ORIGINAL grant after the last awaited budget admission.
          // The outer handler still checks again before publishing the batch.
          if (scope && !(await scope.mayDispatch())) {
            return { status: 401, data: [], failure: 'refused' as const, localRefusal: 'stale' as const };
          }
          if (!isUsableAccountGrant(account) || !isCurrentReadEpoch(account, callerEpoch)) {
            return { status: 503, data: [], failure: 'unreachable' as const, localRefusal: 'stale' as const };
          }
          if (waitLeft(account) > 0 || fedizenInstanceBudget.isCoolingDown()) {
            return { status: 429, data: [], failure: 'refused' as const, localRefusal: 'cooldown' as const };
          }
          if (fedizenPaused()) return { status: 503, data: [], failure: 'unreachable' as const };
          // Keep the slot only for an actual dispatch. A refused queued read
          // must not use another account's scarce requests-per-minute quota.
          reservation.commit();
          return await sendRead(token, path, account, read, isStatus && !scope, opts);
        } finally {
          reservation.cancel(); // no-op once a dispatched fetch committed it
        }
      },
      () => {
        // Distinguish provider-side 429s from Atlas rejecting a request
        // locally. An improved upstream 429 graph alone can hide overload.
        const kind = waitLeft(account) > 0 ? 'cooldown' as const
          : !isCurrentReadEpoch(account, callerEpoch) ? 'stale' as const
          : 'capacity' as const;
        // This shared coalesced result carries ONLY a fixed refusal kind.
        // Each awaiting caller records its own outcome outside the cache.
        return kind === 'cooldown'
          ? { status: 429, data: [], failure: 'refused' as const, localRefusal: kind }
          : { status: 503, data: [], failure: 'unreachable' as const, localRefusal: kind };
      },
      // Recheck after waiting: a 429 from another in-flight route must
      // prohibit a NEW outbound request, not start another rate-limit burst.
      // Reject a queued read after a like, block, GraphQL write or account
      // reconnect. Its caller epoch is already invalid and starting another
      // outbound Fedizen request would waste an upstream rate-limit slot.
      () => waitLeft(account) <= 0 && isUsableAccountGrant(account) &&
        isCurrentReadEpoch(account, callerEpoch),
    ));
  // A write can complete after this GET started but before its result is
  // returned to the caller. Do not reveal or render that old owner state.
  if (!isCurrentReadEpoch(account, callerEpoch) || !isUsableAccountGrant(account) || (scope && !scope.active())) {
    // Even if the shared queued read was refused, this caller's final
    // owner-generation check takes precedence. Count only one outcome.
    fedizenReadMetrics.recordRefusal('stale');
    return { status: 503, data: [], failure: 'unreachable' };
  }
  if (answer.localRefusal) fedizenReadMetrics.recordRefusal(answer.localRefusal, Date.now(), answer.budgetClass);
  // A budget-internal diagnostic must not become part of the public API.
  const { localRefusal: _internal, budgetClass: _cls, ...publicAnswer } = answer;
  return publicAnswer;
}

/** Reads that take this long are logged (route and time only), to tell a slow Fedizen from a slow Atlas. */
const SLOW_READ_MS = 2_500;

async function sendRead(token: string, path: string, account: string, read: (typeof READS)[number], isStatus: boolean, opts: { requireCompleteModeration?: boolean; /** Work nobody is looking at (fedizen-instance-budget.ts `background`). */ background?: boolean; /** What the person just asked for and is waiting on (opening a conversation): may use the whole minute and wait longer for room. */ foreground?: boolean }): Promise<{ status: number; data: unknown[]; next?: string; prev?: string; failure?: FedizenReadFailure; issues?: FedizenReadIssue[] }> {
  // Fedizen stopped answering moments ago (fedizen-breaker.ts): say so at once rather than wait out another 10 s.
  if (!mayAskFedizen()) return { status: 503, data: [], failure: 'unreachable' };
  if (!isUsableAccountGrant(account)) return { status: 401, data: [], failure: 'refused' };

  // Captured at actual dispatch. A late result after a like/block/GraphQL
  // mutation must never recreate the 30-second per-owner status cache.
  const dispatchEpoch = accountReadEpoch(account);
  const started = Date.now();
  noteFetch();
  let response: Response;
  try {
    response = await fetch(`${FEDIZEN}${path}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
      signal: AbortSignal.timeout(10000),
      redirect: 'manual',
      cache: 'no-store',
    });
  } catch (e) {
    // A failed transport is one outbound attempt (status 0), not an HTTP 503
    // from Fedizen. Never record the request path or owner identifier.
    fedizenReadMetrics.record(readRoute(path), 0, Date.now() - started);
    const why = transportDetail(e);
    console.error('Fedizen read unreachable', { route: readRoute(path), why });
    if (why === 'timeout') {
      if (noteFedizenTimeout(readRoute(path))) {
        // Once per pause: where Atlas's pending Fedizen requests are stuck (fedizen-request-stages.server.ts).
        const { fedizenRequestStages, freshConnectionsIfStalled } = await import('./fedizen-request-stages.server');
        const stages = fedizenRequestStages();
        console.warn('Fedizen not answering: reads paused', { seconds: BREAKER.pauseMs / 1000, stages });
        // Stuck inside Atlas rather than at Fedizen: a fresh connection pool, as a restart did (once per 10 min).
        if (freshConnectionsIfStalled()) { reopenFedizenReads(); console.warn('Fedizen requests stalled inside Atlas: fresh connection pool'); }
      }
    } else noteFedizenUnreached();
    return { status: 503, data: [], failure: 'unreachable' };
  }
  noteFedizenAnswered();
  const took = Date.now() - started;
  // Time to response headers, not total page-render or JSON-parse latency.
  // One process-local bounded histogram entry per real upstream HTTP request.
  fedizenReadMetrics.record(readRoute(path), response.status, took);
  if (took >= SLOW_READ_MS) console.warn('Fedizen read slow', { route: readRoute(path), ms: took, status: response.status });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) {
      const ms = noteRateLimited(account, response.headers.get('retry-after'));
      await noteSharedFedizenRateLimited('rest', ms, fedizenInstanceBudget);
      console.warn('Fedizen rate limited', { route: readRoute(path), waitSeconds: Math.round(ms / 1000) });
    } else console.warn('Fedizen read refused', { route: readRoute(path), status: response.status });
    return { status: response.status, data: [], failure: 'refused' };
  }

  let payload: unknown;
  try {
    payload = await readBoundedFedizenJson(response, MAX_PRIVATE_READ_BYTES);
  } catch {
    // Includes decode, timeout/stream, oversize and malformed JSON failures.
    // Do not log bearer values or private response bodies.
    console.warn('Fedizen read unreadable', { route: readRoute(path) });
    return { status: 502, data: [], failure: 'unreadable' };
  }
  // Strictly read ALL block/mute identities for personalized discovery. The
  // ordinary user-facing moderation list keeps its historical tolerant parser.
  // Do not broaden strict parsing to unrelated endpoints or let callers opt
  // into bypassing the existing fixed-path allowlist.
  const isModerationRoute = /^\/api\/v1\/(blocks|mutes)\?limit=80(?:&max_id=[A-Za-z0-9_\-.~=%]{1,512})?$/.test(path);
  const parsed = (opts.requireCompleteModeration && isModerationRoute
    ? completeModerationSchema : read.schema).safeParse(payload);
  if (!parsed.success) {
    // Where the shape differs (field names, array positions and the kind of mismatch), never the values.
    const issues = parsed.error.issues.slice(0, 5).map(i => ({ at: i.path.join('.'), code: i.code }));
    console.warn('Fedizen read did not match', { route: readRoute(path), issues });
    return { status: 502, data: [], failure: 'mismatch', issues };
  }
  if (!isCurrentReadEpoch(account, dispatchEpoch) || !isUsableAccountGrant(account)) {
    return { status: 503, data: [], failure: 'unreachable' };
  }
  if (isStatus) keepStatus(account, path, parsed.data);
  return { status: 200, data: read.single ? [parsed.data] : parsed.data as unknown[], ...pageCursors(response.headers.get('link')) };
}

/** One post (GET /api/v1/statuses/:id): the read kept briefly per account. */
const STATUS_PATH = new RegExp(`^/api/v1/statuses/${ID}$`);

/**
 * The writes Atlas makes as the person, and nothing else:
 * - join or leave a Bonfire group (/api/v1-bonfire/groups/:id/join|leave); follow or unfollow an account;
 * - bookmark, like or boost a post, and undo each; reply to a post; block or unblock a person (Moderation);
 * - create, rename and delete a circle, and add or remove its members (Mastodon Lists, served from Bonfire Circles).
 * Each route names its method and the only body it may carry. Same transport rules as reads: fixed host,
 * no redirects, no caching, bounded reply, nothing logged.
 */
const title = z.object({ title: z.string().trim().min(1).max(100) }).strict();
/**
 * A post: a reply (in the post's audience or a narrower one) or a new post, with its text, an optional content
 * warning, and up to 4 uploaded media ids marked sensitive or not. Text may be empty only when there is media.
 */
/** A poll in a new post (Mastodon: poll[options], poll[expires_in], poll[multiple]); Bonfire takes 2 to 100 options. */
const pollIn = z.object({
  options: z.array(z.string().trim().min(1).max(200)).min(2).max(4),
  expires_in: z.number().int().min(300).max(2_629_746),
  multiple: z.boolean(),
}).strict();
const edit = z.object({ status: z.string().trim().max(5000), spoiler_text: z.string().trim().max(500) }).strict().refine(p => p.status.length > 0 || p.spoiler_text.length > 0, 'empty post');
const report = z.object({
  account_id: z.string().regex(new RegExp(`^${ID}$`)),
  status_ids: z.array(z.string().regex(new RegExp(`^${ID}$`))).max(20).optional(),
  comment: z.string().trim().max(1000),
  category: z.enum(['spam', 'legal', 'violation', 'other']),
  forward: z.boolean(),
}).strict();
const votes = z.object({ choices: z.array(z.number().int().min(0).max(99)).min(1).max(100) }).strict();
const reply = z.object({
  status: z.string().trim().max(5000),
  in_reply_to_id: z.string().regex(new RegExp(`^${ID}$`)).optional(),
  visibility: z.enum(['public', 'unlisted', 'private', 'direct']),
  /** A content warning (Mastodon: spoiler_text; Bonfire stores it as the post's summary). */
  spoiler_text: z.string().trim().min(1).max(500).optional(),
  media_ids: z.array(z.string().regex(new RegExp(`^${ID}$`))).min(1).max(4).optional(),
  sensitive: z.boolean().optional(),
  poll: pollIn.optional(),
}).strict().refine(p => p.status.length > 0 || !!p.media_ids?.length || !!p.poll, 'empty post').refine(p => !(p.poll && p.media_ids?.length), 'a poll has no media').refine(p => p.sensitive === undefined || !!p.media_ids?.length, 'sensitive without media');
const members = z.object({ account_ids: z.array(z.string().regex(new RegExp(`^${ID}$`))).min(1).max(20) }).strict();
/** Mastodon push alerts Atlas offers (Mastodon WebPushSubscription), and who may trigger them. */
const pushData = z.object({
  alerts: z.object({ mention: z.boolean(), status: z.boolean(), reblog: z.boolean(), follow: z.boolean(), follow_request: z.boolean(), favourite: z.boolean(), poll: z.boolean(), update: z.boolean(), quote: z.boolean() }).strict(),
  policy: z.enum(['all', 'followed', 'follower', 'none']),
}).strict();
const B64U = /^[A-Za-z0-9_-]+={0,2}$/;
/** A push subscription pointing at Atlas's relay, never anywhere else (live.server's sibling, push/relay.server.ts). */
const pushSubscribe = z.object({
  subscription: z.object({
    endpoint: z.string().url().max(512).refine(u => /^https:\/\/[^/]+\/api\/push\/relay\/[A-Za-z0-9_-]{22,64}$/.test(u), 'relay'),
    keys: z.object({ p256dh: z.string().regex(B64U).min(80).max(100), auth: z.string().regex(B64U).min(20).max(30) }).strict(),
  }).strict(),
  data: pushData,
}).strict();

const WRITES: { method: 'POST' | 'PUT' | 'DELETE'; match: RegExp; body?: z.ZodTypeAny }[] = [
  // Push notifications through Atlas's relay (Bonfire: MastoPushController; one subscription per access token).
  { method: 'POST', match: /^\/api\/v1\/push\/subscription$/, body: pushSubscribe },
  { method: 'PUT', match: /^\/api\/v1\/push\/subscription$/, body: z.object({ data: pushData }).strict() },
  { method: 'DELETE', match: /^\/api\/v1\/push\/subscription$/ },
  { method: 'POST', match: new RegExp(`^/api/v1-bonfire/groups/${ID}/(join|leave)$`) },
  { method: 'POST', match: new RegExp(`^/api/v1/accounts/${ID}/(follow|unfollow)$`) },
  // Follow or unfollow a hashtag, as Mastodon does (Bonfire: MastoTagController, bonfire_tag; following creates the tag).
  { method: 'POST', match: new RegExp(`^/api/v1/tags/${TAG}/(follow|unfollow)$`) },
  { method: 'POST', match: new RegExp(`^/api/v1/statuses/${ID}/(bookmark|unbookmark|favourite|unfavourite|reblog|unreblog)$`) },
  { method: 'POST', match: /^\/api\/v1\/statuses$/, body: reply },
  { method: 'POST', match: new RegExp(`^/api/v1/accounts/${ID}/(block|unblock|mute|unmute)$`) },
  // Report an account or its posts to Fedizen's moderators (Mastodon POST /reports; Bonfire: flag).
  { method: 'POST', match: /^\/api\/v1\/reports$/, body: report },
  { method: 'POST', match: /^\/api\/v1\/lists$/, body: title },
  { method: 'PUT', match: new RegExp(`^/api/v1/lists/${ID}$`), body: title },
  { method: 'DELETE', match: new RegExp(`^/api/v1/lists/${ID}$`) },
  { method: 'POST', match: new RegExp(`^/api/v1/lists/${ID}/accounts$`), body: members },
  { method: 'DELETE', match: new RegExp(`^/api/v1/lists/${ID}/accounts$`), body: members },
  // Your own posts: delete, and edit their text and content warning (Bonfire: delete_status, update_status).
  { method: 'DELETE', match: new RegExp(`^/api/v1/statuses/${ID}$`) },
  { method: 'PUT', match: new RegExp(`^/api/v1/statuses/${ID}$`), body: edit },
  // Mark notifications read up to one (Mastodon markers), so Fedizen's own unread count and other apps agree.
  { method: 'POST', match: /^\/api\/v1\/markers$/, body: z.union([
    z.object({ notifications: z.object({ last_read_id: z.string().regex(new RegExp(`^${ID}$`)) }).strict() }).strict(),
    // Where the reader is in Home (a position, not "read up to": Bonfire keeps the last one written).
    z.object({ home: z.object({ last_read_id: z.string().regex(new RegExp(`^${ID}$`)) }).strict() }).strict(),
  ]) },
  // Answer someone asking to follow you.
  { method: 'POST', match: new RegExp(`^/api/v1/follow_requests/${ID}/(authorize|reject)$`) },
  // Vote in a poll, by option index (Bonfire: MastoPollController.vote).
  { method: 'POST', match: new RegExp(`^/api/v1/polls/${ID}/votes$`), body: votes },
];
const writeReply = z.object({
  id: z.string().max(64).nullish(),
  // A push subscription's VAPID public key (Mastodon WebPushSubscription.server_key): Atlas's relay checks pushes with it.
  server_key: z.string().regex(/^[A-Za-z0-9_\-=+/]{40,200}$/).nullish().catch(null),
  title: z.string().max(200).nullish(),
  following: z.boolean().nullish(),
  requested: z.boolean().nullish(),
  bookmarked: z.boolean().nullish(),
  favourited: z.boolean().nullish(),
  reblogged: z.boolean().nullish(),
  favourites_count: z.number().int().min(0).nullish(),
  reblogs_count: z.number().int().min(0).nullish(),
  url: z.string().max(2048).nullish(),
  /** Boosting answers with the boost, which wraps the post (whose flags and counts are what changed). */
  reblog: z.object({ reblogged: z.boolean().nullish(), reblogs_count: z.number().int().min(0).nullish() }).nullish(),
  group: z.object({ member: z.boolean().nullish() }).nullish(),
  /** Markers answer with the marker saved. */
  notifications: z.object({ last_read_id: z.string().max(64).nullish().catch(null) }).nullish().catch(null),
  /** Voting answers with the poll itself. */
  options: pollSchema.shape.options.nullish().catch(null),
  votes_count: z.number().int().min(0).nullish().catch(null),
  voters_count: z.number().int().min(0).nullish().catch(null),
  voted: z.boolean().nullish().catch(null),
  own_votes: z.array(z.number().int().min(0).max(100)).max(100).nullish().catch(null),
  expired: z.boolean().nullish().catch(null),
  expires_at: z.string().max(40).nullish().catch(null),
  multiple: z.boolean().nullish().catch(null),
});

/**
 * Read-like POST for the Mastodon status-translation API (never a social
 * mutation). This path is intentionally NOT in WRITES: translating must not
 * invalidate Home/owner caches or gain write scopes.
 *
 * Fixed Fedizen host, fixed validated path, form target only, no redirects,
 * 64 KiB bounded response, one attempt, per-owner queue plus shared instance
 * request budget and Retry-After. Never forward the token to the original
 * status' remote domain. No body, account or token in logs.
 */
export async function fedizenTranslateStatus(
  token: string, statusId: string, lang: string,
): Promise<{ status: number; data: unknown | null }> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(statusId) || !/^[a-z]{2,3}(?:-[A-Za-z]{2,8})?$/.test(lang))
    throw new Error('Unsupported instance translation target.');
  const account = await accountKey(token);
  if (!isUsableAccountGrant(account)) return { status: 401, data: null };
  const epoch = accountGrantEpoch(account);
  const readEpoch = accountReadEpoch(account);
  const valid = () => isUsableAccountGrant(account) &&
    isCurrentGrantEpoch(account, epoch) && isCurrentReadEpoch(account, readEpoch);
  if (!valid()) return { status: 401, data: null };
  if (waitLeft(account) > 0 || fedizenInstanceBudget.isCoolingDown())
    return { status: 429, data: null };

  const answer = await fedizenReadBudget.schedule<{ status: number; data: unknown | null }>(
    account, 'ordinary',
    async () => {
      const reservation = await reserveFedizenBudget('rest', 'ordinary', fedizenInstanceBudget);
      if (!reservation) return { status: 429, data: null };
      try {
        if (!valid()) return { status: 401, data: null };
        if (waitLeft(account) > 0 || fedizenInstanceBudget.isCoolingDown())
          return { status: 429, data: null };
        if (fedizenPaused()) return { status: 503, data: null };
        reservation.commit();
        let response: Response;
        try {
          response = await fetch(`${FEDIZEN}/api/v1/statuses/${statusId}/translate`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              accept: 'application/json',
              'content-type': 'application/x-www-form-urlencoded',
              'user-agent': FEDIZEN_USER_AGENT,
            },
            body: new URLSearchParams({ lang }),
            signal: AbortSignal.timeout(10_000),
            redirect: 'manual',
            cache: 'no-store',
          });
        } catch {
          return { status: 503, data: null };
        }
        if (response.status === 429)
          await noteSharedFedizenRateLimited('rest', noteRateLimited(account, response.headers.get('retry-after')), fedizenInstanceBudget);
        if (!valid()) {
          await response.body?.cancel().catch(() => {});
          return { status: 401, data: null };
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return { status: response.status, data: null };
        }
        try {
          const body = await readBoundedFedizenJson(response, 65_536);
          return valid() ? { status: 200, data: body } : { status: 401, data: null };
        } catch {
          return { status: 502, data: null };
        }
      } finally {
        reservation.cancel();
      }
    },
    () => ({ status: 503, data: null }),
    valid,
  );
  return valid() ? answer : { status: 401, data: null };
}

export async function fedizenSend(token: string, method: 'POST' | 'PUT' | 'DELETE', path: string, body?: Record<string, unknown>,
  ownerPermit?: import('./owner-write-guard.server').OwnerWriteGuard,
): Promise<{ status: number; data: Record<string, unknown> | null }> {
  const route = WRITES.find(w => w.method === method && w.match.test(path));
  if (!route) throw new Error('Unsupported Fedizen write path.');
  if (!route.body !== !body) throw new Error('Unsupported Fedizen write body.');
  const payload = route.body ? route.body.safeParse(body) : null;
  if (payload && !payload.success) throw new Error('Unsupported Fedizen write body.');
  const account = await accountKey(token);
  if (!isUsableAccountGrant(account)) return { status: 401, data: null };
  const grantEpoch = accountGrantEpoch(account);
  if (!(await holdForLimit(account))) {
    return { status: !isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch) ? 401 : 429, data: null };
  }
  if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch)) return { status: 401, data: null };
  // Whatever this account changes, its earlier reads may no longer be true (its own like, boost or reply).
  forgetAccountReads(account);
  if (!(await spendFedizenBudget('rest', fedizenInstanceBudget))) return { status: 429, data: null }; // No cross-replica overrun
  // The owner-grant check is deliberately AFTER the bounded Retry-After/budget
  // waits and directly BEFORE the single non-idempotent HTTP dispatch. Even
  // if another replica disconnects during admission, zero write bytes leave.
  if (ownerPermit) {
    let authorized = false;
    try { authorized = (await ownerPermit()) === true; } catch { /* deny */ }
    if (!authorized) return { status: 401, data: null };
  }
  // The awaited SQL witness can overlap a fresh provider Retry-After or a
  // same-process disconnect. Check again in the same dispatch boundary.
  if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch))
    return { status: 401, data: null };
  if (waitLeft(account) > 0 || fedizenInstanceBudget.isCoolingDown())
    return { status: 429, data: null };
  let response: Response;
  try {
    response = await fetch(`${FEDIZEN}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT, ...(payload ? { 'content-type': 'application/json' } : {}) },
      body: payload ? JSON.stringify(payload.data) : undefined,
      signal: AbortSignal.timeout(10000),
      redirect: 'manual',
      cache: 'no-store',
    });
  } catch (e) {
    if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch)) return { status: 401, data: null };
    console.error('Fedizen write unreachable', { why: transportDetail(e) });
    return { status: 503, data: null };
  }
  // A 429 is instance-wide transport feedback, not owner payload. Record it
  // even when this grant was retired during the in-flight write, so other
  // owners cannot dispatch into Fedizen's Retry-After. Record exactly once.
  if (response.status === 429) await noteSharedFedizenRateLimited('rest', noteRateLimited(account, response.headers.get('retry-after')), fedizenInstanceBudget);
  forgetAccountReads(account); // and again once the write is done, in case a read landed in between
  // The upstream mutation may have committed, but its owner disconnected
  // while the response was pending. Discard the entire reply before parsing.
  if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch)) {
    await response.body?.cancel().catch(() => {});
    return { status: 401, data: null };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch)) return { status: 401, data: null };
    return { status: response.status, data: null };
  }
  try {
    const parsed = writeReply.safeParse(await readBoundedFedizenJson(response, 65536));
    if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch)) return { status: 401, data: null };
    return { status: response.status, data: parsed.success ? parsed.data : null };
  } catch {
    if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch)) return { status: 401, data: null };
    // A 2xx with an empty or unreadable body (DELETE answers {}): the write happened, so report success without state.
    return { status: response.status, data: null };
  }
}


const uploadedSchema = z.object({
  id: z.string().regex(new RegExp(`^${ID}$`)),
  type: z.string().max(20).nullish(),
  preview_url: z.string().max(2048).nullish(),
});
export const MEDIA_UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'video/mp4', 'video/webm'];

/**
 * Uploads one file to Fedizen (POST /api/v2/media, multipart, as Mastodon's API takes it), with its alt text. Only the
 * types Fedizen stores as images or video, at most `maxBytes`. Answers the media id to attach to a post.
 */
export async function fedizenUpload(token: string, file: Blob, name: string, description: string, maxBytes: number,
  ownerPermit?: import('./owner-write-guard.server').OwnerWriteGuard,
): Promise<{ status: number; id?: string; preview?: string }> {
  if (!MEDIA_UPLOAD_TYPES.includes(file.type)) throw new Error('Unsupported Fedizen upload type.');
  if (file.size <= 0 || file.size > maxBytes) throw new Error('Unsupported Fedizen upload size.');
  if (description.length > 1500) throw new Error('Unsupported Fedizen upload description.');
  const form = new FormData();
  form.set('file', file, name.replace(/[^\w.-]+/g, '_').slice(0, 100) || 'upload');
  if (description.trim()) form.set('description', description.trim());
  const account = await accountKey(token);
  if (!isUsableAccountGrant(account)) return { status: 401 };
  const grantEpoch = accountGrantEpoch(account);
  if (!(await holdForLimit(account))) {
    return { status: !isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch) ? 401 : 429 };
  }
  if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch)) return { status: 401 };
  if (!(await spendFedizenBudget('rest', fedizenInstanceBudget))) return { status: 429 }; // Before unrepeatable upload
  // Multipart preparation and budget admission can outlive the canonical
  // owner grant. Refuse the upload at the last awaited boundary before fetch.
  if (ownerPermit) {
    let authorized = false;
    try { authorized = (await ownerPermit()) === true; } catch { /* deny */ }
    if (!authorized) return { status: 401 };
  }
  if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch))
    return { status: 401 };
  if (waitLeft(account) > 0 || fedizenInstanceBudget.isCoolingDown())
    return { status: 429 };
  let response: Response;
  try {
    response = await fetch(`${FEDIZEN}/api/v2/media`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
      body: form,
      // Bonfire stores and resizes (or transcodes) the file before it answers.
      signal: AbortSignal.timeout(file.type.startsWith('video/') ? 120_000 : 45_000),
      redirect: 'manual',
      cache: 'no-store',
    });
  } catch {
    return { status: (isUsableAccountGrant(account) && isCurrentGrantEpoch(account, grantEpoch)) ? 503 : 401 };
  }
  // A retired upload's body remains forbidden, but its upstream 429 still
  // requires a shared cooldown for every active Atlas owner.
  if (response.status === 429) await noteSharedFedizenRateLimited('rest', noteRateLimited(account, response.headers.get('retry-after')), fedizenInstanceBudget);
  if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch)) {
    await response.body?.cancel().catch(() => {});
    return { status: 401 };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch)) return { status: 401 };
    return { status: response.status };
  }
  try {
    const m = uploadedSchema.safeParse(await readBoundedFedizenJson(response, 65536));
    if (!isUsableAccountGrant(account) || !isCurrentGrantEpoch(account, grantEpoch)) return { status: 401 };
    if (!m.success) return { status: 502 };
    const preview = m.data.preview_url && /^https:\/\//.test(m.data.preview_url) ? m.data.preview_url : undefined;
    return { status: response.status, id: m.data.id, ...(preview ? { preview } : {}) };
  } catch {
    return { status: (isUsableAccountGrant(account) && isCurrentGrantEpoch(account, grantEpoch)) ? 502 : 401 };
  }
}
