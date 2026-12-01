import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireSupabaseAuth } from '@/integrations/supabase/auth-middleware';
import type { ForYouPost } from './feed-types';
import { DEFAULT_LIMITS, MAX_ALT, MAX_CW, MAX_TEXT, UPLOAD_CEILING, type ComposeLimits } from './compose-media';
import { allowedCallback, assertFedizenSessionIntent, pollOf, type FediPoll, fedizenReadError, fromAccounts, fromConversations, fromLists, fromNotifications, fromGroupedNotifications, type FedizenNoticeGroup, fromStatuses, hasScope, lookupAcct, type FedizenCircle, type FedizenConversation, type FedizenNotice, type FedizenPerson, type FedizenPost } from './fedizen-feed';
import type { FedizenReadFailure, FedizenReadIssue } from './fedizen.server';

/**
 * Read-only current social identity, bound solely to the authenticated Atlas
 * subject's delegated Fedizen grant. Never trusts a browser-supplied handle.
 * An unavailable/mismatching identity cannot become a fake local profile.
 */
export const getFedizenViewer = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { tokenFor, readVerifiedFedizenViewer } = await import('./fedizen.server');
    const connected = await tokenFor(context.userId);
    if (!connected) return { connected: false as const, viewer: null };
    const viewer = await readVerifiedFedizenViewer(connected.access_token);
    if (!viewer) return { connected: true as const, viewer: null };
    const { matchesLinkedFedizenHandle } = await import('./bonfire-private.server');
    if (!matchesLinkedFedizenHandle(connected.account_handle, viewer.handle)) {
      // This is an authorization mismatch, not a reason to return another
      // identity or fall back to unverified OAuth display metadata.
      return { connected: true as const, viewer: null };
    }
    if (!viewer.avatar && viewer.profileUrl) {
      // Bonfire's Mastodon compatibility adapter can send a generic avatar
      // even when the account's actual ActivityPub actor has a picture.
      // Use the existing DNS/IP-protected actor fetch; accept only the same
      // verified Fedizen account's icon, never another person's profile.
      const { fetchActor } = await import('./article-author.server');
      const { avatarFromVerifiedFedizenActor } = await import('./fedizen-viewer');
      const actor = await fetchActor(viewer.profileUrl).catch(() => null);
      const avatar = avatarFromVerifiedFedizenActor(viewer, actor);
      if (avatar) return { connected: true as const, viewer: { ...viewer, avatar } };
    }
    return { connected: true as const, viewer };
  });

export const getFedizenStatus = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth]).handler(async ({ context }) => {
  const { tokenFor } = await import('./fedizen.server');
  const t = await tokenFor(context.userId);
  return { connected: !!t, handle: t?.account_handle ?? null, canWrite: hasScope(t?.scope, 'write'), nativeReadEnabled: !!t && process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'] === 'verified' };
});

/**
 * Private device-cache partition authority, checked against the CURRENT
 * Supabase grant row, not the 15-second process tokenFor cache. A new OAuth
 * consent, even to the same handle with the same scopes, changes its random
 * generation. A failed/missing migration rejects cached hydration while
 * normal signed-in Fedizen server reads remain available.
 *
 * This does NOT attest to current Fedizen block/mute/delete/visibility state.
 */
export const getFedizenDeviceCacheStatus = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid() }).strict().parse(d))
  .handler(async ({ data, context }) => {
    // A delayed hydrate from the preceding Atlas account must never be
    // mistaken for the newly authenticated session's provider grant.
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { deviceCacheConnection } = await import('./fedizen.server');
    const c = await deviceCacheConnection(context.userId);
    return {
      connected: c.connected,
      handle: c.handle,
      cacheGeneration: c.generation,
      canWrite: c.connected && hasScope(c.scope, 'write'),
      nativeReadEnabled: c.connected && process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'] === 'verified',
      /** Feature negotiated by authenticated server status, never by trusting a browser flag. */
      conditionalLocalEnabled: c.connected && process.env['ATLAS_LOCAL_SYNC_MODE'] === 'verified',
    };
  });

export const startFedizenConnect = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ origin: z.string().max(200), expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    // The request Origin is supplied by the browser, unlike data.origin.
    // Bind the callback to this exact serving origin (and optional deployment
    // allowlist), not merely to any tenant of the same hosting provider.
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { getRequest } = await import('@tanstack/react-start/server');
    const requestOrigin = getRequest().headers.get('origin');
    const redirect = allowedCallback(
      data.origin,
      requestOrigin,
      process.env['ATLAS_FEDIZEN_CALLBACK_ORIGINS'] ?? '',
    );
    if (!redirect) return { url: null, error: 'This address can’t connect to Fedizen.' };
    const { startConnect, FedizenConnectError } = await import('./fedizen.server');
    try { return { url: await startConnect(context.userId, redirect), error: null }; }
    catch (e) {
      const known = e instanceof FedizenConnectError;
      // No raw Error.message, URL, client secret, grant or remote response.
      console.error('Fedizen connection initiation unavailable', {
        stage: known ? e.stage : 'unexpected',
        ...(known && e.httpStatus ? { httpStatus: e.httpStatus } : {}),
        ...(known && e.transport ? { transport: e.transport } : {}),
      });
      return {
        url: null,
        error: known && e.stage === 'storage'
          ? 'Atlas couldn’t save the Fedizen connection. Please retry shortly.'
          : known && e.stage === 'registration-http'
            ? 'Fedizen refused Atlas’s app registration. Please retry shortly.'
            : known && e.stage === 'registration-response'
              ? 'Fedizen returned an invalid registration response. Please retry shortly.'
              : 'Atlas couldn’t contact Fedizen to register the connection. Please retry shortly.',
      };
    }
  });

export const finishFedizenConnect = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ code: z.string().min(1).max(2000), state: z.string().min(1).max(200), expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { finishConnect } = await import('./fedizen.server');
    return finishConnect(context.userId, data.code, data.state);
  });

export const disconnectFedizen = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
  assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
  const { disconnect } = await import('./fedizen.server');
  const { revoked } = await disconnect(context.userId);
  // Clear the old Fedizen identity's follow exclusions and relay counts.
  (await import('./fedibuzz-follows.server')).forgetRelayFollows(context.userId);
  return { ok: true, revoked };
});

/** Direct conversations (Mastodon `GET /api/v1/conversations`, which Bonfire v1.1.0-rc.1 serves) for Messages. */
export type FedizenMessages = { connected: boolean; conversations: FedizenConversation[]; error?: 'not-connected' | 'expired' | 'needs-permission' | 'unavailable' | 'authorization-unverified' };

export const getFedizenMessages = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<FedizenMessages> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    let t: Awaited<ReturnType<typeof tokenFor>>;
    try { t = await tokenFor(context.userId); }
    catch { return { connected: true, conversations: [], error: 'authorization-unverified' }; }
    if (!t) return { connected: false, conversations: [], error: 'not-connected' };
    const { authorizedOwnerReadBatch, bodylessProviderDenial } = await import('./durable-owner-grant.server');
    const batch = await authorizedOwnerReadBatch(context.userId, t.access_token, async (): Promise<FedizenMessages> => {
      const r = await fedizenGet(t.access_token, '/api/v1/conversations?limit=30').catch(() => null);
      const error = r?.status === 401 ? 'expired' as const : r?.status === 403 ? 'needs-permission' as const : r?.status !== 200 ? 'unavailable' as const : undefined;
      return { connected: true, conversations: r?.status === 200 ? fromConversations(r.data as never) : [],
        ...(error ? { error } : {}) };
    }, { denialOf: bodylessProviderDenial });
    return batch.authorized ? batch.value : { connected: true, conversations: [], error: batch.providerDenial ?? 'authorization-unverified' };
  });

export type FedizenHome = {
  connected: boolean;
  /** False for connections made before Atlas asked to act for people: they reconnect once to join groups. */
  canWrite?: boolean;
  /** Verified Fedizen account identifier from the user's own delegated grant. */
  accountHandle: string | null;
  /** Server-authoritative rollout gate; prevents unnecessary native requests while disabled. */
  nativeReadEnabled?: boolean;
  posts: FedizenPost[];
  /** The cursor for the next (older) page of Home, from Fedizen's Link header. */
  next?: string;
  notices: FedizenNotice[];
  error?: 'expired' | 'needs-permission' | 'unavailable';
  /**
   * When these posts were read, if Fedizen didn't answer just now and this is Home as it was then (kept on Atlas's
   * server, home-keep.server.ts, or on this device): the page says how old it is and keeps checking for new posts.
   */
  savedAt?: number;
};
export const getFedizenHome = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<FedizenHome> => {
  assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
  const { tokenFor, fedizenGet } = await import('./fedizen.server');
  const t = await tokenFor(context.userId);
  if (!t) return { connected: false, accountHandle: null, nativeReadEnabled: false, posts: [], notices: [] };
  const { captureOwnerGrantWitness, mayPublishAfterDurableGrantCheck } = await import('./durable-owner-grant.server');
  const epoch = await import('./fedizen-rate-limit');
  const homeAccount = await epoch.accountKey(t.access_token);
  const homeReadEpoch = epoch.accountReadEpoch(homeAccount);
  const localHomeCurrent = () => epoch.isUsableAccountGrant(homeAccount) &&
    epoch.isCurrentReadEpoch(homeAccount, homeReadEpoch);
  const grantWitness = await captureOwnerGrantWitness(context.userId, t.access_token);
  // A different Railway worker could have disconnected a grant that this
  // process still holds in tokenFor's 15-second cache. Fail closed.
  if (!grantWitness) return { connected: true, accountHandle: t.account_handle,
    nativeReadEnabled: false, posts: [], notices: [], error: 'unavailable' };
  const [home, notes] = await Promise.all([fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20', { freshProvider: true }), fedizenGet(t.access_token, '/api/v1/notifications?limit=20')]);
  const error = fedizenReadError(home.status, notes.status);
  // Even when Home returned 200, a concurrent notifications 401/403 can
  // indicate a revoked grant or missing scope. Never pass partial post bodies.
  if (error === 'expired' || error === 'needs-permission') return {
    connected: true, accountHandle: t.account_handle, nativeReadEnabled: false,
    posts: [], notices: [], error,
  };
  // Do not serve an old Home on upstream failure: the OAuth grant can stay
  // unchanged while the user blocks an account directly in Fedizen or a post
  // becomes private/deleted. A stale server copy has no policy revision.
  // Posts' extras and notices' faces still run in their bounded budgets.
  const [posts, notices] = await Promise.all([
    withArticleAuthors(fromStatuses(home.data as never), 2000, t.access_token),
    withActorAvatars(fromNotifications(notes.data as never)),
  ]);
  // SQL consent still valid is insufficient: the same-process block/delete
  // epoch may have advanced during the awaited database witness.
  if (!(await mayPublishAfterDurableGrantCheck(localHomeCurrent, grantWitness))) return {
    connected: true, accountHandle: t.account_handle, nativeReadEnabled: false,
    posts: [], notices: [], error: 'unavailable',
  };
  return {
    connected: true,
    accountHandle: t.account_handle,
    canWrite: hasScope(t.scope, 'write'),
    // An unavailable read is not evidence that a PREVIOUS native page remains
    // authorized. Do not reactivate stale native query data on REST failure.
    nativeReadEnabled: !error && process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'] === 'verified',
    posts,
    notices,
    ...(home.next ? { next: home.next } : {}),
    error,
  };
});

/**
 * Activity, grouped as Mastodon 4.3 does (likes, boosts and follows on the same post as one row), newest first: all
 * notifications or mentions only, and older pages by the cursor Fedizen's Link header gave. Groups Bonfire made per
 * page are joined across pages in the browser (mergeNoticeGroups).
 */
export const getGroupedNotifications = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid(), filter: z.enum(['all', 'replies', 'follows', 'following']).default('all'), max: z.string().min(1).max(512).optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ groups: FedizenNoticeGroup[]; next?: string; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor, fedizenGet, PAGE_CURSOR } = await import('./fedizen.server');
    const { FILTER_TYPES } = await import('./fedizen-feed');
    const cursor = data.max ? encodeURIComponent(data.max) : null;
    if (cursor && !PAGE_CURSOR.test(cursor)) return { groups: [], error: 'unavailable' };
    let t: Awaited<ReturnType<typeof tokenFor>>;
    try { t = await tokenFor(context.userId); }
    catch { return { groups: [], error: 'authorization-unverified' }; }
    if (!t) return { groups: [], error: 'not-connected' };
    return witnessedPrivateRead(context.userId, t.access_token, async () => {
    const types = (FILTER_TYPES[data.filter] ?? []).map(x => `&types%5B%5D=${x}`).join('');
    const r = await fedizenGet(t.access_token, `/api/v2/notifications?limit=40${types}${cursor ? `&max_id=${cursor}` : ''}`, { freshProvider: true }).catch(() => null);
    if (!r || r.status !== 200) return { groups: [], error: r ? problem(r.status) : 'unavailable' };
    const page = r.data[0] as Parameters<typeof fromGroupedNotifications>[0];
    // Whose post a reply answers tells "replied to you" from a reply elsewhere: only looked up when a page has replies.
    const replies = (page.statuses ?? []).some(s => s?.in_reply_to_account_id);
    const meId = replies ? await myAccountId(t.access_token, t.account_handle) : undefined;
    const groups = fromGroupedNotifications(page, meId);
    // Fedizen's placeholder pictures: read each person's own from their actor, as for single notifications.
    const faces = await actorAvatars(groups.flatMap(g => g.people.flatMap(p => (!p.avatar && p.actor ? [p.actor] : []))), 1000);
    const withFaces = faces.size ? groups.map(g => ({ ...g, people: g.people.map(p => (!p.avatar && p.actor && faces.get(p.actor) ? { ...p, avatar: faces.get(p.actor) } : p)) })) : groups;
    return { groups: withFaces, ...(r.next ? { next: r.next } : {}) };
    }, error => ({ groups: [], error }));
  });

/** The reader's own Fedizen account id, from their handle (kept per handle for this server instance's life). */
const myIds = new Map<string, string>();
async function myAccountId(token: string, handle: string | null | undefined): Promise<string | undefined> {
  if (!handle) return undefined;
  const hit = myIds.get(handle);
  if (hit) return hit;
  const { fedizenGet } = await import('./fedizen.server');
  const r = await fedizenGet(token, `/api/v1/accounts/lookup?acct=${encodeURIComponent(handle.replace(/^@/, ''))}`).catch(() => null);
  const id = r?.status === 200 ? (r.data[0] as { id?: string } | undefined)?.id : undefined;
  if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id)) { if (myIds.size > 500) myIds.clear(); myIds.set(handle, id); }
  return id;
}

/**
 * Follow (or unfollow) someone by their Fedizen account id, as Fedizen itself named them in a notification: "Follow
 * back" in Activity, or by a handle from a list the person imported (Settings → Import). No WebFinger check against an
 * actor is needed, unlike following from a profile: the id comes from Fedizen, or the handle is the person's own list.
 */
export const followFedizenAccount = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.and(who).and(z.object({ on: z.boolean() })).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; state: 'following' | 'requested' | 'none' } | { ok: false; error: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    // By handle (an import from another account): Fedizen looks it up, fetching a remote account through WebFinger.
    const id = await accountIdFor(c.token, data);
    if (typeof id !== 'string') return { ok: false, error: id.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'POST', `/api/v1/accounts/${id}/${data.on ? 'follow' : 'unfollow'}`);
    if (r.status < 200 || r.status >= 300) return { ok: false, error: problem(r.status) };
    // Every successful Follow/Unfollow path must invalidate the per-owner
    // cached full following list; otherwise Voices can recommend a person
    // followed from Activity notifications for another ten minutes.
    (await import('./fedibuzz-follows.server')).forgetRelayFollows(context.userId);
    const rel = r.data as { following?: boolean | null; requested?: boolean | null } | null;
    return { ok: true, state: rel?.following ? 'following' : rel?.requested ? 'requested' : data.on ? 'requested' : 'none' };
  });

/** Where the reader stopped reading notifications (Mastodon markers), for unread rows and the Activity badge. */
export const getNotificationMarker = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ lastRead: string | null; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { lastRead: null, error: c.error };
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, '/api/v1/markers?timeline%5B%5D=notifications').catch(() => null);
    if (!r || r.status !== 200) return { lastRead: null, error: r ? problem(r.status) : 'unavailable' };
    const id = (r.data[0] as { notifications?: { last_read_id?: string | null } | null } | undefined)?.notifications?.last_read_id;
    return { lastRead: id && statusId.safeParse(id).success ? id : null };
  });

/** Mark notifications read up to this one (Mastodon markers); Fedizen keeps it for every app. */
export const setNotificationMarker = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ lastRead: statusId }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'POST', '/api/v1/markers', { notifications: { last_read_id: data.lastRead } });
    return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, error: problem(r.status) };
  });

/** Where the reader is in Home (Mastodon markers, kept on Fedizen), and when it was saved, to open there on any device. */
export const getHomeMarker = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ lastRead: string | null; updatedAt: number | null; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { lastRead: null, updatedAt: null, error: c.error };
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, '/api/v1/markers?timeline%5B%5D=home').catch(() => null);
    if (!r || r.status !== 200) return { lastRead: null, updatedAt: null, error: r ? problem(r.status) : 'unavailable' };
    const m = (r.data[0] as { home?: { last_read_id?: string | null; updated_at?: string | null } | null } | undefined)?.home;
    const id = m?.last_read_id;
    const at = m?.updated_at ? Date.parse(m.updated_at) : NaN;
    return { lastRead: id && statusId.safeParse(id).success ? id : null, updatedAt: Number.isFinite(at) ? at : null };
  });

/** Save where the reader is in Home (Mastodon markers): Fedizen keeps it for every app, its own web app included. */
export const setHomeMarker = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ lastRead: statusId }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'POST', '/api/v1/markers', { home: { last_read_id: data.lastRead } });
    return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, error: problem(r.status) };
  });

/** An older page of Home (max_id cursor from the previous page's Link header), loaded before the reader reaches it. */

export const getFedizenHomePage = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid(), max: z.string().min(1).max(512) }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; next?: string; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor, fedizenGet, PAGE_CURSOR } = await import('./fedizen.server');
    const cursor = encodeURIComponent(data.max);
    if (!PAGE_CURSOR.test(cursor)) return { posts: [], error: 'unavailable' };
    let t: Awaited<ReturnType<typeof tokenFor>>;
    try { t = await tokenFor(context.userId); }
    catch { return { posts: [], error: 'authorization-unverified' }; }
    if (!t) return { posts: [], error: 'not-connected' };
    const { authorizedOwnerReadBatch, bodylessProviderDenial } = await import('./durable-owner-grant.server');
    const batch = await authorizedOwnerReadBatch(context.userId, t.access_token, async () => {
      // New provider authorization is required for every older Home page,
      // not a retained server microcache from before a block or delete.
      const r = await fedizenGet(t.access_token,
        `/api/v1/timelines/home?limit=20&max_id=${cursor}`, { freshProvider: true }).catch(() => null);
      if (!r || r.status !== 200) return { posts: [], error: r ? problem(r.status) : 'unavailable' as const };
      return { posts: await withArticleAuthors(fromStatuses(r.data as never), 800, t.access_token),
        ...(r.next ? { next: r.next } : {}) };
    }, { denialOf: bodylessProviderDenial });
    return batch.authorized ? batch.value : { posts: [], error: batch.providerDenial ?? 'authorization-unverified' };
  });

/**
 * The newest page of Home only (no notifications), for the background check for new posts. The browser works out
 * which are new against what it shows, so this needs no cursor and can't miss posts if Fedizen's cursors change.
 */

export const getFedizenHomeLatest = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; notices?: FedizenNotice[]; next?: string; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    let t: Awaited<ReturnType<typeof tokenFor>>;
    try { t = await tokenFor(context.userId); }
    catch { return { posts: [], error: 'authorization-unverified' }; }
    if (!t) return { posts: [], error: 'not-connected' };
    const { authorizedOwnerReadBatch, bodylessProviderDenial } = await import('./durable-owner-grant.server');
    const batch = await authorizedOwnerReadBatch(context.userId, t.access_token, async () => {
      const [r, n] = await Promise.all([
        fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20', { freshProvider: true }).catch(() => null),
        fedizenGet(t.access_token, '/api/v1/notifications?limit=20').catch(() => null),
      ]);
      // A definitive denial on either simultaneous endpoint dominates the
      // other endpoint's 200, with no partial private response.
      const combinedError = fedizenReadError(r?.status ?? 0, n?.status ?? 0);
      if (combinedError === 'expired' || combinedError === 'needs-permission')
        return { posts: [], error: combinedError };
      if (!r || r.status !== 200) return { posts: [], error: r ? problem(r.status) : 'unavailable' as const };
      const [posts, notices] = await Promise.all([
        withArticleAuthors(fromStatuses(r.data as never), 1200, t.access_token),
        n?.status === 200 ? withActorAvatars(fromNotifications(n.data as never), 800) : Promise.resolve(null),
      ]);
      return { posts, ...(r.next ? { next: r.next } : {}), ...(notices ? { notices } : {}) };
    }, { denialOf: bodylessProviderDenial });
    return batch.authorized ? batch.value : { posts: [], error: batch.providerDenial ?? 'authorization-unverified' };
  });

/** Feed enrichment lives in feed-enrich.server.ts (shared with native Bonfire Home); loaded on the server only. */
const enrich = () => import('./feed-enrich.server');
const withArticleAuthors = async (...a: Parameters<typeof import('./feed-enrich.server').withArticleAuthors>) => (await enrich()).withArticleAuthors(...a);
const withActorAvatars = async (...a: Parameters<typeof import('./feed-enrich.server').withActorAvatars>) => (await enrich()).withActorAvatars(...a);
const withArticleAuthorsAndFaces = async (...a: Parameters<typeof import('./feed-enrich.server').withArticleAuthorsAndFaces>) => (await enrich()).withArticleAuthorsAndFaces(...a);
const actorAvatars = async (...a: Parameters<typeof import('./feed-enrich.server').actorAvatars>) => (await enrich()).actorAvatars(...a);

/* ── Saved (Bonfire bookmarks) and Circles (Bonfire circles, as Mastodon Lists) ─────────────────────────── */

type Problem = 'not-connected' | 'needs-permission' | 'expired' | 'unavailable' | 'rate-limited' | 'authorization-unverified';
const me = z.object({ expectedAtlasUserId: z.string().uuid() });
const ulid = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const problem = (status: number): Problem => (status === 401 ? 'expired' : status === 403 ? 'needs-permission' : status === 429 ? 'rate-limited' : 'unavailable');
/** An older page's cursor (from Fedizen's Link header, sent back as it came). */
const cursorInput = z.string().min(1).max(512);

/**
 * One page of a Fedizen timeline: the first, or an older one by `max` (the cursor Fedizen's Link header gave). Link
 * previews' creators are found within `budget` on the first page and a shorter one on older pages, which the reader
 * hasn't reached yet and shouldn't wait on.
 */
async function timelinePage(token: string, path: string, max: string | undefined,
  freshProvider = false): Promise<{ status: number; posts: FedizenPost[]; next?: string }> {
  const { fedizenGet, PAGE_CURSOR } = await import('./fedizen.server');
  const cursor = max ? encodeURIComponent(max) : undefined;
  if (cursor && !PAGE_CURSOR.test(cursor)) return { status: 400, posts: [] };
  const r = await fedizenGet(token, `${path}${cursor ? `&max_id=${cursor}` : ''}`,
    freshProvider ? { freshProvider: true } : {}).catch(() => null);
  if (!r || r.status !== 200) return { status: r?.status ?? 0, posts: [] };
  return { status: 200, posts: await withArticleAuthors(fromStatuses(r.data as never), cursor ? 800 : 2000, token), ...(r.next ? { next: r.next } : {}) };
}

/** The connection for a personal read or write; writes need a grant that includes `write`. */
async function connection(userId: string, write = false): Promise<{ error: 'not-connected' | 'needs-permission' } | { token: string }> {
  const { tokenFor } = await import('./fedizen.server');
  const t = await tokenFor(userId);
  if (!t) return { error: 'not-connected' as const };
  if (write && !hasScope(t.scope, 'write')) return { error: 'needs-permission' as const };
  return { token: t.access_token };
}

/**
 * Existing Phase 12 owner-grant boundary for another PRIVATE REST family.
 * Never publish a partial owner-specific response on failed pre/postflight.
 * Stale content epochs are distinct from revoked grants: an overlapping
 * like/bookmark write is retryable, not a reason to permanently disconnect.
 */
async function witnessedPrivateRead<T>(
  ownerId: string, token: string, read: () => Promise<T>,
  blank: (error: Problem) => T,
): Promise<T> {
  const { authorizedOwnerReadBatch, bodylessProviderDenial } =
    await import('./durable-owner-grant.server');
  const batch = await authorizedOwnerReadBatch(ownerId, token, read, {
    denialOf: bodylessProviderDenial,
  });
  return batch.authorized ? batch.value : blank(
    batch.providerDenial ?? (batch.superseded ? 'unavailable' : 'authorization-unverified'),
  );
}

/** Your Fedizen bookmarks, newest first. Each post keeps the audience its author gave it. */

export const getFedizenSaved = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { posts: [], error: c.error };
    const { authorizedOwnerReadBatch, bodylessProviderDenial } = await import('./durable-owner-grant.server');
    const batch = await authorizedOwnerReadBatch(context.userId, c.token, async () => {
      const { fedizenGet } = await import('./fedizen.server');
      const r = await fedizenGet(c.token, '/api/v1/bookmarks?limit=40', { freshProvider: true }).catch(() => null);
      return r?.status === 200
        ? { posts: await withArticleAuthors(fromStatuses(r.data as never).map(p => ({ ...p, bookmarked: true })), 2000, c.token) }
        : { posts: [], error: r ? problem(r.status) : 'unavailable' as const };
    }, { denialOf: bodylessProviderDenial });
    return batch.authorized ? batch.value : { posts: [], error: batch.providerDenial ?? 'authorization-unverified' };
  });

/** Bookmark or unbookmark a Fedizen post. */
export const setFedizenSaved = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId: ulid, on: z.boolean() }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; saved: boolean } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'POST', `/api/v1/statuses/${data.statusId}/${data.on ? 'bookmark' : 'unbookmark'}`);
    if (r.status < 200 || r.status >= 300) return { ok: false, error: problem(r.status) };
    return { ok: true, saved: typeof r.data?.bookmarked === 'boolean' ? r.data.bookmarked : data.on };
  });

/** Like or boost a Fedizen post, or undo it. Answers with what Fedizen now says (flag and count) when it says. */
export const setFedizenReaction = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId: ulid, kind: z.enum(['like', 'boost']), on: z.boolean() }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; on: boolean; count?: number } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const verb = data.kind === 'like' ? (data.on ? 'favourite' : 'unfavourite') : (data.on ? 'reblog' : 'unreblog');
    const r = await fedizenSend(c.token, 'POST', `/api/v1/statuses/${data.statusId}/${verb}`);
    if (r.status < 200 || r.status >= 300) return { ok: false, error: problem(r.status) };
    const d = (r.data ?? {}) as { favourited?: boolean | null; reblogged?: boolean | null; favourites_count?: number | null; reblogs_count?: number | null; reblog?: { reblogged?: boolean | null; reblogs_count?: number | null } | null };
    const flag = data.kind === 'like' ? d.favourited : (d.reblog?.reblogged ?? d.reblogged);
    const count = data.kind === 'like' ? d.favourites_count : (d.reblog?.reblogs_count ?? d.reblogs_count);
    return { ok: true, on: typeof flag === 'boolean' ? flag : data.on, ...(typeof count === 'number' ? { count } : {}) };
  });

/** People to mention: Fedizen's account search for what follows "@" (name or handle), at most six. */
export const searchFedizenPeople = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ q: z.string().trim().regex(/^@?[A-Za-z0-9_.-]{1,64}(@[A-Za-z0-9.-]{0,253})?$/) }).parse(d))
  .handler(async ({ data, context }): Promise<{ people: FedizenPerson[]; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { people: [], error: c.error };
    const { fedizenGet } = await import('./fedizen.server');
    const q = data.q.replace(/^@/, '').replace(/@$/, '');
    const r = await fedizenGet(c.token, `/api/v1/accounts/search?q=${encodeURIComponent(q)}&limit=6`).catch(() => null);
    if (!r || r.status !== 200) return { people: [], error: r ? problem(r.status) : 'unavailable' };
    return { people: fromAccounts(r.data as never).slice(0, 6) };
  });

/**
 * Your circles on Fedizen, with their descriptions when GraphQL `myCircles` answers (`describable`: descriptions can be
 * read and saved). Otherwise REST /api/v1/lists, which has names only.
 */
export const getFedizenCircles = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ circles: FedizenCircle[]; canWrite: boolean; describable: boolean; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    let t: Awaited<ReturnType<typeof tokenFor>>;
    try { t = await tokenFor(context.userId); }
    catch { return { circles: [], canWrite: false, describable: false, error: 'authorization-unverified' }; }
    if (!t) return { circles: [], canWrite: false, describable: false, error: 'not-connected' };
    return witnessedPrivateRead(context.userId, t.access_token, async () => {
    const canWrite = hasScope(t.scope, 'write');
    try {
      const { readMyCircles } = await import('./fedizen-circles.server');
      return { circles: await readMyCircles(t.access_token), canWrite, describable: true };
    } catch { /* GraphQL couldn't answer: names from REST */ }
    const r = await fedizenGet(t.access_token, '/api/v1/lists');
    return r.status === 200 ? { circles: fromLists(r.data as never), canWrite, describable: false } : { circles: [], canWrite, describable: false, error: problem(r.status) };
    }, error => ({ circles: [], canWrite: false, describable: false, error }));
  });

/**
 * Creates a circle, or renames it and sets its description, with GraphQL (`createCircle` / `updateCircle`). Both name
 * and description are always sent: Bonfire's update replaces the description with whatever it's given.
 */
export const saveFedizenCircle = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({
    id: ulid.optional(),
    title: z.string().trim().min(1).max(100),
    summary: z.string().trim().max(500).default(''),
  }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; circle: FedizenCircle } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { saveCircle } = await import('./fedizen-circles.server');
    const { BonfireGraphQLError } = await import('./bonfire-graphql.server');
    try {
      return { ok: true, circle: await saveCircle(c.token, { ...(data.id ? { id: data.id } : {}), title: data.title, summary: data.summary }) };
    } catch (e) {
      const status = e instanceof BonfireGraphQLError ? e.status : undefined;
      return { ok: false, error: status ? problem(status) : 'unavailable' };
    }
  });

/** Your saved audiences on Fedizen (named custom boundaries), for the composer. Empty when GraphQL can't answer. */
export const getFedizenAudiences = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ audiences: import('./fedizen-circles').FedizenAudience[]; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { audiences: [], error: c.error };
    return witnessedPrivateRead(context.userId, c.token,
      async (): Promise<{ audiences: import('./fedizen-circles').FedizenAudience[]; error?: Problem }> => {
    try {
      const { readMyAudiences } = await import('./fedizen-circles.server');
      return { audiences: await readMyAudiences(c.token) };
    } catch {
      return { audiences: [], error: 'unavailable' as const };
    }
    }, error => ({ audiences: [], error }));
  });

/**
 * Who is in one circle, and which of them follow you. On Fedizen a circle post reaches only the members who follow you
 * (bonfire_federate_activitypub e5489e3 `AdapterUtils.external_recipients_for_object`: "delivery stays gated on
 * mentioned-or-following"; locally, Home shows the outboxes of people you follow). `followsYou` is null when Fedizen's
 * relationships couldn't be read.
 */
export const getFedizenCircleMembers = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ id: ulid }).parse(d))
  .handler(async ({ data, context }): Promise<{ people: FedizenPerson[]; followsYou: string[] | null; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { people: [], followsYou: null, error: c.error };
    return witnessedPrivateRead(context.userId, c.token, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, `/api/v1/lists/${data.id}/accounts?limit=80`);
    if (r.status !== 200) return { people: [], followsYou: null, error: problem(r.status) };
    const people = fromAccounts(r.data as never);
    const { followersAmong } = await import('./fedizen-circles');
    const ids = people.map(p => p.id).filter(id => /^[A-Za-z0-9_-]{1,64}$/.test(id));
    const chunks = Array.from({ length: Math.ceil(ids.length / 40) }, (_, i) => ids.slice(i * 40, i * 40 + 40));
    const answers = await Promise.all(chunks.map(chunk => fedizenGet(c.token, `/api/v1/accounts/relationships?${chunk.map(id => `id%5B%5D=${id}`).join('&')}`).catch(() => null)));
    // A denied relationship lookup supersedes any concurrent successful
    // list response. Missing permissions are not a valid partial audience.
    const denied = answers.map(a => a?.status).find(status => status === 401 || status === 403);
    if (denied) return { people: [], followsYou: null, error: problem(denied) };
    const followsYou = answers.every(a => a?.status === 200) ? answers.flatMap((a, i) => followersAmong(a!.data, chunks[i])) : null;
    return { people, followsYou };
    }, error => ({ people: [], followsYou: null, error }));
  });

/** Create, rename or delete a circle. */
export const changeFedizenCircle = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ action: z.enum(['create', 'rename', 'delete']), id: ulid.optional(), title: z.string().trim().min(1).max(100).optional() })
    .refine(v => (v.action === 'create' ? !!v.title && !v.id : v.action === 'rename' ? !!v.id && !!v.title : !!v.id && !v.title)).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; circle?: FedizenCircle } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = data.action === 'create' ? await fedizenSend(c.token, 'POST', '/api/v1/lists', { title: data.title })
      : data.action === 'rename' ? await fedizenSend(c.token, 'PUT', `/api/v1/lists/${data.id}`, { title: data.title })
      : await fedizenSend(c.token, 'DELETE', `/api/v1/lists/${data.id}`);
    if (r.status < 200 || r.status >= 300) return { ok: false, error: problem(r.status) };
    const id = typeof r.data?.id === 'string' ? r.data.id : data.id;
    return { ok: true, circle: id && data.action !== 'delete' ? { id, title: (typeof r.data?.title === 'string' && r.data.title) || data.title! } : undefined };
  });

/** Add someone to a circle by handle (looked up on Fedizen), or remove them by account id. */
export const changeFedizenCircleMember = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ id: ulid, add: z.string().trim().min(1).max(320).optional(), addId: ulid.optional(), remove: ulid.optional() })
    .refine(v => [v.add, v.addId, v.remove].filter(Boolean).length === 1).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; person?: FedizenPerson } | { ok: false; error: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenGet, fedizenSend } = await import('./fedizen.server');
    let person: FedizenPerson | undefined;
    let accountId = data.remove ?? data.addId;
    if (data.add) {
      const acct = lookupAcct(data.add);
      if (!acct) return { ok: false, error: 'not-found' };
      const found = await fedizenGet(c.token, `/api/v1/accounts/lookup?acct=${encodeURIComponent(acct)}`);
      if (found.status === 404 || (found.status === 200 && !found.data.length)) return { ok: false, error: 'not-found' };
      if (found.status !== 200) return { ok: false, error: problem(found.status) };
      person = fromAccounts(found.data as never)[0];
      if (!person) return { ok: false, error: 'not-found' };
      accountId = person.id;
    }
    const r = await fedizenSend(c.token, data.remove ? 'DELETE' : 'POST', `/api/v1/lists/${data.id}/accounts`, { account_ids: [accountId!] });
    if (r.status < 200 || r.status >= 300) return { ok: false, error: problem(r.status) };
    return { ok: true, person };
  });

/* ── Moderation: people you block (Bonfire blocks, through the Mastodon API) ──────────────────────────── */

/** People you block on Fedizen. Bonfire lists blocked instances with them in its own pages; its API returns people only. */
export const getFedizenBlocks = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ people: FedizenPerson[]; canWrite: boolean; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    let t: Awaited<ReturnType<typeof tokenFor>>;
    try { t = await tokenFor(context.userId); }
    catch { return { people: [], canWrite: false, error: 'authorization-unverified' }; }
    if (!t) return { people: [], canWrite: false, error: 'not-connected' };
    return witnessedPrivateRead(context.userId, t.access_token, async () => {
    const r = await fedizenGet(t.access_token, '/api/v1/blocks?limit=80');
    const canWrite = hasScope(t.scope, 'write');
    return r.status === 200 ? { people: fromAccounts(r.data as never), canWrite } : { people: [], canWrite, error: problem(r.status) };
    }, error => ({ people: [], canWrite: false, error }));
  });

/** Block someone by handle (looked up on Fedizen), or unblock them by account id. */
export const changeFedizenBlock = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ block: z.string().trim().min(1).max(320).optional(), unblock: ulid.optional() }).refine(v => !!v.block !== !!v.unblock).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; person?: FedizenPerson } | { ok: false; error: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenGet, fedizenSend } = await import('./fedizen.server');
    let person: FedizenPerson | undefined;
    let accountId = data.unblock;
    if (data.block) {
      const acct = lookupAcct(data.block);
      if (!acct) return { ok: false, error: 'not-found' };
      const found = await fedizenGet(c.token, `/api/v1/accounts/lookup?acct=${encodeURIComponent(acct)}`);
      if (found.status === 404 || (found.status === 200 && !found.data.length)) return { ok: false, error: 'not-found' };
      if (found.status !== 200) return { ok: false, error: problem(found.status) };
      person = fromAccounts(found.data as never)[0];
      if (!person) return { ok: false, error: 'not-found' };
      accountId = person.id;
    }
    const r = await fedizenSend(c.token, 'POST', `/api/v1/accounts/${accountId}/${data.block ? 'block' : 'unblock'}`);
    if (r.status < 200 || r.status >= 300) return { ok: false, error: problem(r.status) };
    (await import('./moderation-cache.server')).forgetModeration(context.userId);
    return { ok: true, person };
  });

/* ── Feeds: For You and pinned circles ──────────────────────────────────────────────────────── */

/**
 * For You: your home timeline (people you follow), the timelines of up to four hashtags you follow, and the
 * most-discussed posts of the past week in the groups you're in, merged and ranked (rankForYou). A source that
 * fails is left out and named in `missing`, so the rest still shows.
 */
type PrivateForYouResult = { posts: ForYouPost[]; tags: string[]; groups: string[]; missing: ('following' | 'tags' | 'groups')[]; next?: ForYouCursors; error?: Problem };
export const getForYou = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ older: forYouCursors.optional() }).parse(d))
  .handler(async ({ data, context }): Promise<PrivateForYouResult> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { posts: [], tags: [], groups: [], missing: [], error: c.error };
    return witnessedPrivateRead(context.userId, c.token, async (): Promise<PrivateForYouResult> => {
    if (data.older) return olderForYou(c.token, data.older);
    const [{ fedizenGet }, { joinedGroups, popularInGroups }, { rankForYou, fromGroupPost }] = await Promise.all([import('./fedizen.server'), import('./groups.server'), import('./feed-types')]);
    const missing: ('following' | 'tags' | 'groups')[] = [];
    const [home, followed, joined] = await Promise.all([
      fedizenGet(c.token, '/api/v1/timelines/home?limit=20'),
      fedizenGet(c.token, '/api/v1/followed_tags?limit=20'),
      joinedGroups(context.userId).catch(() => null),
    ]);
    // A provider denial in EITHER owner-authenticated source dominates
    // successful parallel responses; do not publish a partial personalized feed.
    const denied = [home.status, followed.status].find(s => s === 401 || s === 403);
    if (denied) return { posts: [], tags: [], groups: [], missing: [], error: problem(denied) };
    if (home.status !== 200) missing.push('following');
    const tags = followed.status === 200 ? (followed.data as { name: string }[]).map(t => t.name.replace(/^#/, '')).slice(0, 4) : [];
    if (followed.status !== 200) missing.push('tags');
    const [tagFeeds, popular] = await Promise.all([
      Promise.all(tags.map(async tag => {
        // One tag that can't be read leaves the others, and the rest of For You, untouched.
        const r = await fedizenGet(c.token, `/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=10`).catch(() => null);
        return { tag, status: r?.status ?? 0, ok: r?.status === 200, posts: r?.status === 200 ? fromStatuses(r.data as never) : [], next: r?.status === 200 ? r.next : undefined };
      })),
      joined ? popularInGroups(joined.groups.map(g => g.id)).catch(() => null) : Promise.resolve(null),
    ]);
    const tagDenial = tagFeeds.map(t => t.status).find(s => s === 401 || s === 403);
    if (tagDenial) return { posts: [], tags: [], groups: [], missing: [], error: problem(tagDenial) };
    if (tagFeeds.some(t => !t.ok) && !missing.includes('tags')) missing.push('tags');
    if (!joined || !joined.complete || !popular || !popular.complete) missing.push('groups');
    const joinedByName = new Map((joined?.groups ?? []).map(g => [g.name.toLowerCase(), g] as const));
    const posts = rankForYou({
      following: home.status === 200 ? fromStatuses(home.data as never) : [],
      tags: tagFeeds.map(({ tag, posts }) => ({ tag, posts })),
      // A post shared into several of your groups counts once for each of them. Each is matched to your joined group
      // of that name for its id and avatar (the chip shows the avatar and opens the group).
      groups: (popular?.posts ?? []).flatMap(p => (p.groups?.length ? p.groups : [p.group]).map(group => {
        const g = group ? joinedByName.get(group.toLowerCase()) : undefined;
        return { ...fromGroupPost(p), group, ...(g ? { groupId: g.id, ...(g.avatar ? { groupAvatar: g.avatar } : {}) } : {}) };
      })),
    });
    // Group posts come from Fedizen's public feed, which doesn't know what you've liked, boosted or saved: read each
    // as you see it. One that can't be read keeps Share only, so no button claims a state it doesn't know.
    const hydrate = async (p: ForYouPost): Promise<ForYouPost> => {
      if (!p.id.startsWith('g-') || !p.statusId) return p;
      const r = await fedizenGet(c.token, `/api/v1/statuses/${p.statusId}`).catch(() => null);
      const s = r?.status === 200 ? fromStatuses(r.data as never)[0] : undefined;
      if (!s) { const { statusId: _drop, ...rest } = p; return rest as ForYouPost; }
      return { ...p, statusId: s.statusId, bookmarked: s.bookmarked, counts: s.counts, liked: s.liked, boosted: s.boosted, visibility: s.visibility, article: p.article ?? s.article,
        // The REST read also carries what the public feed leaves out: an attached video and the full preview image.
        ...(s.video && !p.video ? { video: s.video } : {}), ...(!p.image && s.image ? { image: s.image } : {}), ...(s.collections && !p.collections ? { collections: s.collections } : {}) } as ForYouPost;
    };
    // Reading group posts (as many at a time as one account may read, a new one as soon as one finishes; more would
    // only queue and be refused while Fedizen is slow) and the links' credits and players (as on Following) at the same
    // time; each post then takes its credits, face and booster's face from the second.
    const [{ inPool }, { PER_ACCOUNT_READS }] = await Promise.all([import('./in-pool'), import('./fedizen-read-budget')]);
    const [hydrated, enriched] = await Promise.all([inPool(posts, PER_ACCOUNT_READS, hydrate), withArticleAuthors(posts)]);
    const withAuthors = hydrated.map((h, i) => {
      const e = enriched[i] as ForYouPost | undefined;
      if (!e || e.id !== h.id) return h;
      return { ...h, ...(e.article ? { article: e.article } : {}), ...(e.avatar ? { avatar: e.avatar } : {}), ...(e.booster && h.booster ? { booster: e.booster } : {}) } as ForYouPost;
    });
    const next = forYouNext(home.status === 200 ? home.next : undefined, tagFeeds);
    return { posts: withAuthors as ForYouPost[], tags, groups: (joined?.groups ?? []).map(g => g.name), missing, ...(next ? { next } : {}) };
    }, error => ({ posts: [], tags: [], groups: [], missing: [], error }));
  });

/** Where For You's sources continue: Home's cursor and each followed hashtag's (Fedizen's Link headers). */
const forYouCursors = z.object({
  home: cursorInput.optional(),
  tags: z.record(z.string().regex(/^[\p{L}\p{N}_]{1,100}$/u), cursorInput).refine(t => Object.keys(t).length <= 4).optional(),
});
export type ForYouCursors = z.infer<typeof forYouCursors>;
function forYouNext(home: string | undefined, tags: { tag: string; next?: string }[]): ForYouCursors | undefined {
  const t = Object.fromEntries(tags.flatMap(x => (x.next ? [[x.tag, x.next]] : [])));
  return home || Object.keys(t).length ? { ...(home ? { home } : {}), ...(Object.keys(t).length ? { tags: t } : {}) } : undefined;
}

/**
 * For You further down: the next page of Home and of each followed hashtag it drew from, ranked the same way. Groups'
 * popular posts are a ranked set of the last 7 days, not a timeline, so they come only with the first page.
 */
async function olderForYou(token: string, older: ForYouCursors): Promise<PrivateForYouResult> {
  const [{ fedizenGet, PAGE_CURSOR }, { rankForYou }] = await Promise.all([import('./fedizen.server'), import('./feed-types')]);
  const at = (c: string) => { const e = encodeURIComponent(c); return PAGE_CURSOR.test(e) ? e : null; };
  const missing: ('following' | 'tags' | 'groups')[] = [];
  const homeCursor = older.home ? at(older.home) : null;
  const tagEntries = Object.entries(older.tags ?? {}).flatMap(([tag, c]) => { const e = at(c); return e ? [[tag, e] as const] : []; });
  const [home, tagFeeds] = await Promise.all([
    homeCursor ? fedizenGet(token, `/api/v1/timelines/home?limit=20&max_id=${homeCursor}`, { freshProvider: true }).catch(() => null) : Promise.resolve(null),
    Promise.all(tagEntries.map(async ([tag, c]) => {
      const r = await fedizenGet(token, `/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=10&max_id=${c}`, { freshProvider: true }).catch(() => null);
      return { tag, status: r?.status ?? 0, ok: r?.status === 200, posts: r?.status === 200 ? fromStatuses(r.data as never) : [], next: r?.status === 200 ? r.next : undefined };
    })),
  ]);
  const denied = [home?.status, ...tagFeeds.map(t => t.status)].find(s => s === 401 || s === 403);
  if (denied) return { posts: [], tags: [], groups: [], missing: [], error: problem(denied) };
  if (homeCursor && home?.status !== 200) missing.push('following');
  if (tagFeeds.some(t => !t.ok)) missing.push('tags');
  const posts = rankForYou({ following: home?.status === 200 ? fromStatuses(home.data as never) : [], tags: tagFeeds.map(({ tag, posts }) => ({ tag, posts })), groups: [] });
  const next = forYouNext(home?.status === 200 ? home.next : undefined, tagFeeds);
  return { posts: await withArticleAuthors(posts, 800, token) as ForYouPost[], tags: tagFeeds.map(t => t.tag), groups: [], missing, ...(next ? { next } : {}) };
}

/** The hashtags the person follows on Fedizen (lowercase, no "#"), for marking posts that use them. */
export const getFollowedTags = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ tags: string[]; names?: string[]; full?: boolean; variants?: Record<string, string>; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { tags: [], error: c.error };
    return witnessedPrivateRead(context.userId, c.token,
      async (): Promise<{ tags: string[]; names?: string[]; full?: boolean; variants?: Record<string, string>; error?: Problem }> => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, '/api/v1/followed_tags?limit=200').catch(() => null);
    if (!r || r.status !== 200) return { tags: [], error: r ? problem(r.status) : 'unavailable' };
    const names = (r.data as { name: string }[]).map(t => t.name.replace(/^#/, ''));
    const tags = [...new Set(names.map(n => n.toLowerCase()))];
    // The other spellings Atlas follows for each (spelling → the followed hashtag), so their posts read as it.
    const { storedVariants } = await import('./fedibuzz-follows.server');
    const variants: Record<string, string> = {};
    for (const [tag, vs] of await storedVariants(context.userId)) if (tags.includes(tag)) for (const v of vs) variants[v] ??= tag;
    return { tags, names, full: names.length >= 200, variants };
    }, error => ({ tags: [], error }));
  });

/** Follow or unfollow a hashtag from the person's Fedizen account, as Mastodon does: one tap on the tag's page. */
export const setTagFollow = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ tag: z.string().regex(/^[\p{L}\p{N}_]{1,100}$/u), on: z.boolean() }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; following: boolean } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'POST', `/api/v1/tags/${encodeURIComponent(data.tag)}/${data.on ? 'follow' : 'unfollow'}`);
    // Unfollowing a tag Fedizen has never seen answers 404: either way, it isn't followed.
    const notFound = !data.on && r.status === 404;
    if (!notFound && (r.status < 200 || r.status >= 300)) return { ok: false, error: problem(r.status) };
    // Behind the scenes, the tag's FediBuzz relay too, so posts with it from across the fediverse reach Fedizen
    // (fedibuzz-follows.server.ts). Best effort: the hashtag follow stands whether or not the relay answers.
    await tagRelayFollow(context.userId, c.token, data.tag, data.on);
    return { ok: true, following: notFound ? false : typeof r.data?.following === 'boolean' ? r.data.following : data.on };
  });

async function tagRelayFollow(userId: string, token: string, tag: string, on: boolean) {
  const [{ tagRelay }, f, { fedizenGet }] = await Promise.all([import('./fedibuzz'), import('./fedibuzz-follows.server'), import('./fedizen.server')]);
  const relay = tagRelay(tag);
  if (relay && on) await f.followRelay(token, relay, true).catch(() => 'failed');
  // Unfollowed: its relay goes too, unless another followed hashtag brings this one in as a spelling of itself.
  if (relay && !on && !(await f.neededAsSpelling(userId, relay.key))) await f.followRelay(token, relay, false).catch(() => 'failed');
  // Its other spellings (#PS5 → #PS5Pro, #PlayStation5) come and go with it (tag-variants.ts).
  if (on) await f.followSpellings(userId, token, tag).catch(() => []);
  else {
    const r = await fedizenGet(token, '/api/v1/followed_tags?limit=200').catch(() => null);
    const followed = r?.status === 200 ? (r.data as { name: string }[]).map(x => x.name.replace(/^#/, '')) : [];
    await f.unfollowSpellings(userId, token, tag, followed).catch(() => undefined);
  }
  f.forgetRelayFollows(userId);
}

/**
 * How many FediBuzz relays the person follows (Atlas leaves them out of the following count), and whether the whole
 * following list could be read.
 */
export const getRelayFollows = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ count: number; complete: boolean; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor } = await import('./fedizen.server');
    const t = await tokenFor(context.userId);
    if (!t) return { count: 0, complete: false, error: 'not-connected' };
    const { relayFollows } = await import('./fedibuzz-follows.server');
    const r = await relayFollows(context.userId, t.access_token, t.account_handle);
    return { count: r.relays.length, complete: r.complete };
  });

/**
 * The handles the person follows on Fedizen (full, lowercase), so Voices to know can leave out who they already
 * follow. Relays aren't in it. `complete` is false when the list couldn't all be read.
 */
export const getFollowedHandles = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ refresh: z.boolean().optional() }).strict().parse(d))
  .handler(async ({ data, context }): Promise<{ handles: string[]; complete: boolean; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor } = await import('./fedizen.server');
    const t = await tokenFor(context.userId);
    if (!t) return { handles: [], complete: false, error: 'not-connected' };
    const [{ following, forgetRelayFollows }, { relayFromAcct }] = await Promise.all([
      import('./fedibuzz-follows.server'), import('./fedibuzz'),
    ]);
    // A user's explicit Retry must bypass the ten-minute shared following
    // cache, which can contain a transient partial (complete:false) read.
    // Strict owner auth above prevents invalidating another account's cache.
    if (data.refresh) forgetRelayFollows(context.userId);
    const f = await following(context.userId, t.access_token, t.account_handle);
    return { handles: f.accts.filter(a => !relayFromAcct(a)), complete: f.complete };
  });

/**
 * Hashtags followed before Atlas followed their relays: follows the missing relays (up to 10 a call), once the whole
 * following list could be read, so a relay already followed is never followed twice.
 */
export const syncTagRelays = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ followed: number; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    const t = await tokenFor(context.userId);
    if (!t) return { followed: 0, error: 'not-connected' };
    if (!hasScope(t.scope, 'write')) return { followed: 0, error: 'needs-permission' };
    const f = await import('./fedibuzz-follows.server');
    const [tags, follows] = await Promise.all([
      fedizenGet(t.access_token, '/api/v1/followed_tags?limit=200').catch(() => null),
      f.relayFollows(context.userId, t.access_token, t.account_handle),
    ]);
    if (!tags || tags.status !== 200 || !follows.complete) return { followed: 0 };
    const names = (tags.data as { name: string }[]).map(x => x.name.replace(/^#/, ''));
    let followed = 0;
    for (const relay of f.missingTagRelays(names, follows)) {
      const state = await f.followRelay(t.access_token, relay, true).catch(() => 'failed' as const);
      if (state === 'following' || state === 'requested') followed++;
    }
    // Hashtags followed before Atlas looked for their other spellings: a few at a time.
    const stored = await f.storedVariants(context.userId);
    for (const name of names.filter(n => !stored.has(n.toLowerCase())).slice(0, 3)) {
      followed += (await f.followSpellings(context.userId, t.access_token, name).catch(() => [])).length;
    }
    if (followed) f.forgetRelayFollows(context.userId);
    return { followed };
  });

/** A hashtag's feed as the person sees it on Fedizen: the posts using it that they may see and act on (Bonfire applies
 *  each post's audience to their account). */
export const getFedizenTagFeed = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ tag: z.string().regex(/^[\p{L}\p{N}_]{1,100}$/u), max: cursorInput.optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; next?: string; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { posts: [], error: c.error };
    return witnessedPrivateRead(context.userId, c.token,
      async (): Promise<{ posts: FedizenPost[]; next?: string; error?: Problem }> => {
    const r = await timelinePage(c.token, `/api/v1/timelines/tag/${encodeURIComponent(data.tag)}?limit=20`, data.max, true);
    if (r.status !== 200) return { posts: [], error: r.status ? problem(r.status) : 'unavailable' };
    return { posts: r.posts, ...(r.next ? { next: r.next } : {}) };
    }, error => ({ posts: [], error }));
  });

/** Fedizen's Local timeline (its own members' public posts) as the person reads it, so each post can be acted on;
 *  older pages by the Link cursor. Signed out or not connected, Feeds shows the public GraphQL feed instead. */
/**
 * A conditional request is only a bandwidth optimization. Atlas ALWAYS reads
 * the latest owner-authenticated Local page from Fedizen; only its complete
 * normalized page can be compared to a device-submitted digest. An unchanged
 * result has zero posts deliberately: the browser must still possess the
 * exact original page, same owner/consent and unrevoked in-memory fence.
 *
 * Guarded by ATLAS_LOCAL_SYNC_MODE=verified (OFF by default). No client hint
 * skips a provider read, moderation check, OAuth validation or rate budget.
 */
const localCandidate = z.object({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  generation: z.string().uuid(),
});

export const getFedizenLocal = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ max: cursorInput.optional(), cached: localCandidate.optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; next?: string; error?: Problem; unchanged?: true }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { posts: [], error: c.error };
    const { authorizedOwnerReadBatch, bodylessProviderDenial } = await import('./durable-owner-grant.server');
    const batch = await authorizedOwnerReadBatch(context.userId, c.token, async () => {
      const mayCheck = !!data.cached && !data.max && process.env['ATLAS_LOCAL_SYNC_MODE'] === 'verified';
      const { deviceCacheConnection } = await import('./fedizen.server');
      // This fast path never skips a current provider read. The helper
      // checks the owner at dispatch AND again after validation, whether
      // the result is a fresh page or an unchanged metadata reply.
      const first = mayCheck ? await deviceCacheConnection(context.userId).catch(() => null) : null;
      const currentKey = mayCheck ? await (await import('./fedizen-rate-limit')).accountKey(c.token) : null;
      const r = await timelinePage(c.token, '/api/v1/timelines/local?limit=20', data.max, true);
      if (r.status !== 200) return { posts: [], error: r.status ? problem(r.status) : 'unavailable' as const };
      const full = { posts: r.posts, ...(r.next ? { next: r.next } : {}) };
      if (data.cached && first && currentKey === first.grantKey &&
          first.generation === data.cached.generation && mayCheck) {
        const last = await deviceCacheConnection(context.userId).catch(() => null);
        const { mayReuseFreshLocal } = await import('./server-authoritative-local-sync');
        if (await mayReuseFreshLocal({
          page: full, claimedDigest: data.cached.digest, claimedGeneration: data.cached.generation,
          generationBefore: first.generation, generationAfter: last?.generation ?? null,
          grantBoundBefore: first.grantKey === currentKey,
          grantBoundAfter: !!last && last.grantKey === currentKey,
          fullProviderAnswer: true,
        })) return { posts: [], unchanged: true as const };
      }
      return full;
    }, { denialOf: bodylessProviderDenial });
    return batch.authorized ? batch.value : { posts: [], error: batch.providerDenial ?? 'authorization-unverified' };
  });

/** A circle's feed: posts from the people in it (Bonfire serves circles as Mastodon lists). */

export const getCircleFeed = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ id: ulid, max: cursorInput.optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; next?: string; error?: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { posts: [], error: c.error };
    const { authorizedOwnerReadBatch, bodylessProviderDenial } = await import('./durable-owner-grant.server');
    const batch = await authorizedOwnerReadBatch(context.userId, c.token, async () => {
      const r = await timelinePage(c.token, `/api/v1/timelines/list/${data.id}?limit=20`, data.max, true);
      if (r.status === 404) return { posts: [], error: 'not-found' as const };
      if (r.status !== 200) return { posts: [], error: r.status ? problem(r.status) : 'unavailable' as const };
      return { posts: r.posts, ...(r.next ? { next: r.next } : {}) };
    }, { denialOf: bodylessProviderDenial });
    return batch.authorized ? batch.value : { posts: [], error: batch.providerDenial ?? 'authorization-unverified' };
  });

/** What Fedizen takes in a post: its upload size limits (capped by what Atlas relays) and length. */
export const getFedizenComposeLimits = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<ComposeLimits> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return DEFAULT_LIMITS;
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, '/api/v2/instance').catch(() => null);
    const conf = (r?.status === 200 ? (r.data[0] as { configuration?: { statuses?: { max_characters?: number | null } | null; media_attachments?: { image_size_limit?: number | null; video_size_limit?: number | null } | null } | null }) : null)?.configuration;
    const cap = (n: number | null | undefined, fallback: number) => Math.min(UPLOAD_CEILING, n && n > 0 ? n : fallback);
    return {
      imageBytes: cap(conf?.media_attachments?.image_size_limit, DEFAULT_LIMITS.imageBytes),
      videoBytes: cap(conf?.media_attachments?.video_size_limit, DEFAULT_LIMITS.videoBytes),
      maxChars: Math.min(MAX_TEXT, conf?.statuses?.max_characters ?? MAX_TEXT),
    };
  });

/**
 * Uploads one image or video for a post, with its alt text (multipart, relayed to Fedizen's /api/v2/media). The
 * size limit is Fedizen's own, read again here rather than trusted from the browser.
 */
export const uploadFedizenMedia = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => {
    if (!(d instanceof FormData)) throw new Error('Expected a form.');
    const file = d.get('file');
    if (!(file instanceof Blob)) throw new Error('Expected a file.');
    const parsed = me.extend({ description: z.string().max(MAX_ALT) }).parse({ expectedAtlasUserId: d.get('expectedAtlasUserId'), description: d.get('description') ?? '' });
    return { ...parsed, file, name: typeof (file as File).name === 'string' ? (file as File).name : 'upload' };
  })
  .handler(async ({ data, context }): Promise<{ ok: true; id: string; preview?: string } | { ok: false; error: Problem | 'too-large' | 'unsupported' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenGet, fedizenUpload, MEDIA_UPLOAD_TYPES } = await import('./fedizen.server');
    if (!MEDIA_UPLOAD_TYPES.includes(data.file.type)) return { ok: false, error: 'unsupported' };
    const r0 = await fedizenGet(c.token, '/api/v2/instance').catch(() => null);
    const ma = (r0?.status === 200 ? (r0.data[0] as { configuration?: { media_attachments?: { image_size_limit?: number | null; video_size_limit?: number | null } | null } | null }) : null)?.configuration?.media_attachments;
    const video = data.file.type.startsWith('video/');
    const limit = Math.min(UPLOAD_CEILING, (video ? ma?.video_size_limit : ma?.image_size_limit) || (video ? DEFAULT_LIMITS.videoBytes : DEFAULT_LIMITS.imageBytes));
    if (data.file.size > limit) return { ok: false, error: 'too-large' };
    const r = await fedizenUpload(c.token, data.file, data.name, data.description, limit);
    if (!r.id) return { ok: false, error: r.status === 413 ? 'too-large' : r.status === 422 ? 'unsupported' : problem(r.status) };
    return { ok: true, id: r.id, ...(r.preview ? { preview: r.preview } : {}) };
  });

/**
 * Publishes a new post or a reply on Fedizen: text, an optional content warning, an audience, up to 4 uploaded media
 * or a poll. Replies go this way too, so they can carry everything a post can.
 * As on Mastodon, a content warning marks the media sensitive.
 */
export const postOnFedizen = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({
    /** The post this answers: a reply, with everything a new post can carry. */
    inReplyToId: ulid.optional(),
    text: z.string().trim().max(MAX_TEXT),
    cw: z.string().trim().max(MAX_CW).optional(),
    visibility: z.enum(['public', 'unlisted', 'private', 'direct']),
    mediaIds: z.array(ulid).max(4).default([]),
    sensitive: z.boolean().default(false),
    poll: z.object({ options: z.array(z.string().trim().min(1).max(200)).min(2).max(4), expiresIn: z.number().int().min(300).max(2_629_746), multiple: z.boolean() }).optional(),
  }).refine(p => p.text.length > 0 || p.mediaIds.length > 0 || !!p.poll, 'empty post').refine(p => !(p.poll && p.mediaIds.length), 'a poll has no media').parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; url?: string; id?: string } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const media = data.mediaIds.length > 0;
    const r = await fedizenSend(c.token, 'POST', '/api/v1/statuses', {
      status: data.text, visibility: data.visibility,
      ...(data.inReplyToId ? { in_reply_to_id: data.inReplyToId } : {}),
      ...(data.cw ? { spoiler_text: data.cw } : {}),
      ...(media ? { media_ids: data.mediaIds, sensitive: data.sensitive || !!data.cw } : {}),
      ...(data.poll ? { poll: { options: data.poll.options, expires_in: data.poll.expiresIn, multiple: data.poll.multiple } } : {}),
    });
    if (r.status < 200 || r.status >= 300) return { ok: false, error: problem(r.status) };
    const url = typeof r.data?.url === 'string' && /^https:\/\/fedizen\.net\//.test(r.data.url) ? r.data.url : undefined;
    const id = typeof r.data?.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(r.data.id) ? r.data.id : undefined;
    return { ok: true, ...(url ? { url } : {}), ...(id ? { id } : {}) };
  });


/**
 * A new Public, Quiet public or Fedizen-only post through Bonfire GraphQL `createPost` (CREATE_POST_DOCUMENT says why not REST):
 * the person's text, content warning and up to 4 uploaded media, who may quote it (lib/quote-policy), and, when
 * quoting, the quoted post (FEP-044f; if its author must approve quotes, Bonfire sends them a request).
 */
export const createPostOnFedizen = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({
    quoteId: ulid.optional(),
    text: z.string().trim().max(MAX_TEXT),
    cw: z.string().trim().max(MAX_CW).optional(),
    visibility: z.enum(['public', 'unlisted', 'local', 'saved']),
    /** With `saved`: one of the person's saved audiences on Fedizen (getFedizenAudiences). */
    audienceId: ulid.optional(),
    mediaIds: z.array(ulid).max(4).default([]),
    quotes: z.enum(['anyone', 'ask', 'nobody']),
  }).refine(p => p.text.length > 0 || p.mediaIds.length > 0, 'empty post')
    .refine(p => (p.visibility === 'saved') === !!p.audienceId, 'audience').refine(p => p.visibility !== 'saved' || !p.quoteId, 'no quotes to a saved audience').parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; url?: string; id?: string } | { ok: false; error: Problem | 'no-audience' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    // A saved audience is sent as the post's boundary, so it must be one of the person's own: checked with Fedizen first.
    if (data.visibility === 'saved') {
      const { readMyAudiences } = await import('./fedizen-circles.server');
      const mine = await readMyAudiences(c.token).catch(() => null);
      if (!mine) return { ok: false, error: 'unavailable' };
      if (!mine.some(a => a.id === data.audienceId)) return { ok: false, error: 'no-audience' };
    }
    const boundary = data.visibility === 'saved' ? data.audienceId! : data.visibility;
    // Who the audience includes is the person's own choice on Fedizen; quoting such a post isn't offered to anyone.
    const quotes = data.visibility === 'saved' ? 'nobody' as const : data.quotes;
    const { requestBonfireGraphQL, BonfireGraphQLError } = await import('./bonfire-graphql.server');
    const { CREATE_POST_DOCUMENT } = await import('./bonfire/graphql/operations');
    const { quotePermissions } = await import('./quote-policy');
    try {
      const r = await requestBonfireGraphQL({
        operation: 'mutation', document: CREATE_POST_DOCUMENT, accessToken: c.token,
        variables: {
          postContent: { htmlBody: data.text, ...(data.cw ? { summary: data.cw } : {}) },
          boundary, permissions: quotePermissions(quotes, data.visibility === 'local' ? 'local' : 'everyone'),
          ...(data.quoteId ? { quoteId: data.quoteId } : {}),
          ...(data.mediaIds.length ? { uploadedMedia: data.mediaIds } : {}),
        },
        validate: v => z.object({ createPost: z.object({ id: z.string().max(64), activity: z.object({ canonicalUri: z.string().max(2048).nullish() }).nullish() }) }).parse(v).createPost,
      });
      const url = r.activity?.canonicalUri && /^https:\/\/fedizen\.net\//.test(r.activity.canonicalUri) ? r.activity.canonicalUri : undefined;
      const id = /^[A-Za-z0-9_-]{1,64}$/.test(r.id) ? r.id : undefined;
      return { ok: true, ...(url ? { url } : {}), ...(id ? { id } : {}) };
    } catch (e) {
      const status = e instanceof BonfireGraphQLError ? e.status : undefined;
      return { ok: false, error: status ? problem(status) : 'unavailable' };
    }
  });

/**
 * A post only the chosen circles (Profile → Circles) may see, read and reply to, through GraphQL `createPost`
 * (CREATE_CIRCLE_POST_DOCUMENT says why `toCircles` alone isn't enough). Afterwards Atlas reads the post's grants back:
 * `shared` is 'confirmed' only when Fedizen shows every circle may read it, 'missing' when it shows otherwise, and
 * 'unknown' when it couldn't be read. No poll (createPost takes none) and no sensitive mark without a content warning.
 */
export const createCirclePostOnFedizen = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({
    text: z.string().trim().max(MAX_TEXT),
    cw: z.string().trim().max(MAX_CW).optional(),
    circleIds: z.array(ulid).min(1).max(10),
    mediaIds: z.array(ulid).max(4).default([]),
  }).refine(p => p.text.length > 0 || p.mediaIds.length > 0, 'empty post').parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; url?: string; id?: string; shared: 'confirmed' | 'missing' | 'unknown' } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { requestBonfireGraphQL, BonfireGraphQLError } = await import('./bonfire-graphql.server');
    const { CREATE_CIRCLE_POST_DOCUMENT, POST_GRANTS_DOCUMENT } = await import('./bonfire/graphql/operations');
    const { circlePermissions, circleReadCheck } = await import('./quote-policy');
    const circleIds = [...new Set(data.circleIds)];
    let created: { id: string; activity?: { canonicalUri?: string | null } | null };
    try {
      created = await requestBonfireGraphQL({
        operation: 'mutation', document: CREATE_CIRCLE_POST_DOCUMENT, accessToken: c.token,
        variables: {
          postContent: { htmlBody: data.text, ...(data.cw ? { summary: data.cw } : {}) },
          toCircles: circleIds, permissions: circlePermissions(circleIds),
          ...(data.mediaIds.length ? { uploadedMedia: data.mediaIds } : {}),
        },
        validate: v => z.object({ createPost: z.object({ id: z.string().max(64), activity: z.object({ canonicalUri: z.string().max(2048).nullish() }).nullish() }) }).parse(v).createPost,
      });
    } catch (e) {
      const status = e instanceof BonfireGraphQLError ? e.status : undefined;
      return { ok: false, error: status ? problem(status) : 'unavailable' };
    }
    const id = /^[A-Za-z0-9_-]{1,64}$/.test(created.id) ? created.id : undefined;
    const url = created.activity?.canonicalUri && /^https:\/\/fedizen\.net\//.test(created.activity.canonicalUri) ? created.activity.canonicalUri : undefined;
    let shared: 'confirmed' | 'missing' | 'unknown' = 'unknown';
    if (id) {
      try {
        const grants = await requestBonfireGraphQL({
          operation: 'query', document: POST_GRANTS_DOCUMENT, accessToken: c.token, variables: { id },
          validate: v => z.object({ post: z.object({ permissionGrants: z.array(z.object({ permission: z.string(), can: z.array(z.object({ id: z.string() })).nullish() })).nullish() }).nullable() }).parse(v).post?.permissionGrants,
        });
        shared = circleReadCheck(grants, circleIds);
      } catch { /* posted; whether the circles can read it is unknown */ }
    }
    return { ok: true, shared, ...(url ? { url } : {}), ...(id ? { id } : {}) };
  });

type GifProblem = 'not-configured' | 'busy' | 'unavailable';

/**
 * GIFs for the composer's picker from KLIPY (lib/klipy.server): trending with no `q`, else a search. Signed-in only,
 * so Atlas's KLIPY key is spent on its own people; KLIPY sees Atlas's server, not the person.
 */
export const getGifs = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({
    q: z.string().trim().max(100).default(''),
    page: z.number().int().min(1).max(40).default(1),
    locale: z.string().regex(/^[a-z]{2}_[A-Z]{2}$/).optional(),
  }).parse(d))
  .handler(async ({ data }): Promise<{ ok: true; gifs: import('./klipy.server').Gif[]; hasNext: boolean } | { ok: false; error: GifProblem }> => {
    const { listGifs, KlipyError } = await import('./klipy.server');
    try { return { ok: true, ...(await listGifs(data.q, data.page, data.locale)) }; }
    catch (e) { return { ok: false, error: e instanceof KlipyError ? e.reason : 'unavailable' }; }
  });

/** Whether this Atlas has a KLIPY key, so the composer offers GIFs at all. */
export const getGifsEnabled = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth]).handler(async () => {
  const { klipyKey } = await import('./klipy.server');
  return { enabled: !!klipyKey() };
});

/**
 * Puts a KLIPY GIF on Fedizen as an image of the person's, with its alt text, when the post is sent: the server looks
 * the GIF up by slug (never a URL from the browser), takes the largest size within Fedizen's image limit, checks
 * it really is a GIF, and uploads it as any other image. Answers the media id to attach.
 */
export const attachGifOnFedizen = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ slug: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/), description: z.string().max(MAX_ALT) }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; id: string } | { ok: false; error: Problem | GifProblem | 'too-large' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenGet, fedizenUpload } = await import('./fedizen.server');
    const k = await import('./klipy.server');
    const r0 = await fedizenGet(c.token, '/api/v2/instance').catch(() => null);
    const limit = Math.min(UPLOAD_CEILING, (r0?.status === 200 ? (r0.data[0] as { configuration?: { media_attachments?: { image_size_limit?: number | null } | null } | null }) : null)?.configuration?.media_attachments?.image_size_limit || DEFAULT_LIMITS.imageBytes);
    try {
      const file = k.pickFile(await k.gifItem(data.slug), limit);
      if (!file) return { ok: false, error: 'too-large' };
      const gif = await k.downloadGif(file.url, limit);
      const r = await fedizenUpload(c.token, gif, `${data.slug}.gif`, data.description, limit);
      if (!r.id) return { ok: false, error: r.status === 413 ? 'too-large' : problem(r.status) };
      await k.countShare(data.slug);
      return { ok: true, id: r.id };
    } catch (e) {
      return { ok: false, error: k.isTooLarge(e) ? 'too-large' : e instanceof k.KlipyError ? e.reason : 'unavailable' };
    }
  });


/* ── Your own posts, polls, follow requests and post search ───────────────────────────────────────────── */

const statusId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** Deletes one of your own posts (Fedizen checks it's yours: Bonfire's delete_status answers 403 otherwise). */
export const deleteFedizenPost = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'DELETE', `/api/v1/statuses/${data.statusId}`);
    return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, error: r.status === 404 ? 'not-found' : problem(r.status) };
  });

/**
 * A post's text and content warning, to edit it, as Mastodon's edit starts from the status source. Bonfire answers
 * the stored HTML; Atlas edits plain text, one paragraph per blank line.
 */
export const getFedizenPostSource = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; text: string; cw: string } | { ok: false; error: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { ok: false, error: c.error };
    return witnessedPrivateRead(context.userId, c.token,
      async (): Promise<{ ok: true; text: string; cw: string } | { ok: false; error: Problem | 'not-found' }> => {
    const { fedizenGet } = await import('./fedizen.server');
    const { htmlToParagraphs } = await import('./spotlight');
    const r = await fedizenGet(c.token, `/api/v1/statuses/${data.statusId}/source`).catch(() => null);
    const src = r?.status === 200 ? r.data[0] as { text?: string; spoiler_text?: string | null } | undefined : undefined;
    if (!src) return { ok: false, error: r?.status === 404 ? 'not-found' : problem(r?.status ?? 503) };
    const raw = src.text ?? '';
    const text = /<[a-z][^>]*>/i.test(raw) ? htmlToParagraphs(raw).join('\n\n') : raw;
    return { ok: true, text, cw: (src.spoiler_text ?? '').trim() };
    }, error => ({ ok: false, error }));
  });

/** Edits the text and content warning of one of your own posts (Mastodon PUT /statuses/:id; Bonfire update_status). */
export const editFedizenPost = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId, text: z.string().trim().max(MAX_TEXT), cw: z.string().trim().max(MAX_CW).default('') })
    .refine(p => p.text.length > 0 || p.cw.length > 0, 'empty post').parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'PUT', `/api/v1/statuses/${data.statusId}`, { status: data.text, spoiler_text: data.cw });
    return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, error: r.status === 404 ? 'not-found' : problem(r.status) };
  });

/** Votes in a poll by option index, and answers the poll's counts after the vote. */
export const voteOnFedizenPoll = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ pollId: statusId, choices: z.array(z.number().int().min(0).max(99)).min(1).max(100) }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; poll?: FediPoll } | { ok: false; error: Problem | 'closed' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'POST', `/api/v1/polls/${data.pollId}/votes`, { choices: [...new Set(data.choices)] });
    if (r.status < 200 || r.status >= 300) return { ok: false, error: r.status === 422 ? 'closed' : problem(r.status) };
    const poll = r.data ? pollOf({ ...(r.data as object), id: data.pollId } as never) : null;
    return { ok: true, ...(poll ? { poll } : {}) };
  });

/** A poll's latest counts (to refresh results). */
export const getFedizenPoll = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ pollId: statusId }).parse(d))
  .handler(async ({ data, context }): Promise<{ poll: FediPoll | null }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { poll: null };
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, `/api/v1/polls/${data.pollId}`).catch(() => null);
    return { poll: r?.status === 200 ? pollOf(r.data[0] as never) : null };
  });

/**
 * A post and its conversation, as the reader may see it on Fedizen: the post itself, the posts above it and every
 * reply under it (Mastodon /statuses/:id and /statuses/:id/context; Bonfire reads its own reply tree, so replies it
 * hasn't fetched from other servers aren't there yet). Arranged in the browser (thread.ts).
 */
export const getFedizenThread = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId, refresh: z.boolean().optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ post: FedizenPost | null; ancestors: FedizenPost[]; descendants: FedizenPost[]; capped?: true; slow?: true; error?: Problem | 'not-found'; retryInMs?: number }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const empty = { post: null, ancestors: [], descendants: [] };
    const c = await connection(context.userId);
    if ('error' in c) return { ...empty, error: c.error };
    const { captureOwnerGrantWitness, mayPublishAfterDurableGrantCheck } = await import('./durable-owner-grant.server');
    const grantWitness = await captureOwnerGrantWitness(context.userId, c.token);
    if (!grantWitness) return { ...empty, error: 'unavailable' as const };
    const [{ fedizenGet, fedizenRoomIn }, epoch] = await Promise.all([
      import('./fedizen.server'), import('./fedizen-rate-limit'),
    ]);
    // A reply can be enriched after its own authenticated status GET. If a
    // same-process grant retirement/mutation happens during that enrichment,
    // the successful earlier GET is no longer a current content witness.
    const account = await epoch.accountKey(c.token);
    const startedAtEpoch = epoch.accountReadEpoch(account);
    const mayPublish = () => epoch.isUsableAccountGrant(account) &&
      epoch.isCurrentReadEpoch(account, startedAtEpoch);
    // Opening a conversation is what the reader is waiting on: it may use the whole of Atlas's minute with Fedizen
    // and wait for room (fedizen-instance-budget.ts). Checking an open one for new replies is ordinary work.
    const opts = data.refresh ? {} : { foreground: true };
    const [one, ctx] = await Promise.all([
      fedizenGet(c.token, `/api/v1/statuses/${data.statusId}`, opts).catch(() => null),
      fedizenGet(c.token, `/api/v1/statuses/${data.statusId}/context`, opts).catch(() => null),
    ]);
    // `slow`: Fedizen didn't answer within fedizenGet's time limit (or couldn't be reached), rather than refusing.
    const slow = (r: Awaited<ReturnType<typeof fedizenGet>> | null) => !r || r.failure === 'unreachable';
    // Refused for now (Fedizen's limit, or Atlas's share of it spent): when to try again, so the page waits for room.
    const retryInMs = [one, ctx].some(r => r?.status === 429) ? Math.min(60_000, Math.max(2_000, fedizenRoomIn('ordinary'))) : undefined;
    // A prior conversation body is NOT an authorization witness. A block,
    // deletion or audience change can happen in Fedizen while Atlas is
    // rate-limited, with no local write/epoch event. Never fall back to a
    // 15-minute process-held thread on a transient failure or grant denial.
    if (one?.status === 404) return { ...empty, error: 'not-found' as const };
    if (!one || one.status !== 200) {
      return { ...empty, error: one ? problem(one.status) : 'unavailable',
        ...(slow(one) ? { slow: true as const } : {}), ...(retryInMs ? { retryInMs } : {}) };
    }
    const [post] = fromStatuses(one.data as never);
    if (!post) return { ...empty, error: 'not-found' as const };
    if (ctx?.status !== 200) {
      // Context 401/403 can mean the grant is no longer authorized, even
      // though the concurrent root status returned 200. Do not leak partial
      // post content across that definitive boundary.
      if (ctx?.status === 401 || ctx?.status === 403)
        return { ...empty, error: problem(ctx.status) };
      // An independently fresh root post can remain visible, but stale
      // cached ancestors/replies MUST NOT accompany it.
      const [fresh] = await withArticleAuthorsAndFaces([post], 1500);
      if (!(await mayPublishAfterDurableGrantCheck(mayPublish, grantWitness)))
        return { ...empty, error: 'unavailable' as const };
      return { ...empty, post: fresh ?? post, error: 'unavailable' as const,
        ...(slow(ctx) ? { slow: true as const } : {}), ...(retryInMs ? { retryInMs } : {}) };
    }
    const raw = ctx.data[0] as { ancestors: never[]; descendants: never[] };
    const all = await withArticleAuthorsAndFaces([post, ...fromStatuses(raw.ancestors), ...fromStatuses(raw.descendants)], 1500);
    const n = raw.ancestors.length;
    // Fedizen sends at most CONTEXT_REPLY_LIMIT replies and no way to ask for more: say so when it may have stopped there.
    const { CONTEXT_REPLY_LIMIT } = await import('./thread-limits');
    const capped = raw.descendants.length >= CONTEXT_REPLY_LIMIT;
    const whole = { post: all[0]!, ancestors: all.slice(1, 1 + n), descendants: all.slice(1 + n), ...(capped ? { capped: true as const } : {}) };
    if (!(await mayPublishAfterDurableGrantCheck(mayPublish, grantWitness)))
      return { ...empty, error: 'unavailable' as const };
    return whole;
  });

/** People asking to follow you: a locked account approves each one (Mastodon /follow_requests). */
export const getFollowRequests = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ people: (FedizenPerson & { acct?: string; actor?: string })[]; total?: number; error?: Problem; detail?: { status: number; failure?: FedizenReadFailure; issues?: FedizenReadIssue[] } }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { people: [], error: c.error };
    return witnessedPrivateRead(context.userId, c.token, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const { fullAcct } = await import('./fedizen-feed');
    const { isPublicHttpsUrl } = await import('./article-author');
    const r = await fedizenGet(c.token, '/api/v1/follow_requests?limit=40').catch(() => null);
    // The status and kind of failure go back with the error (no content), so a failing read can be told apart from the page.
    if (!r || r.status !== 200) return { people: [], error: r ? problem(r.status) : 'unavailable', ...(r ? { detail: { status: r.status, failure: r.failure, ...(r.issues ? { issues: r.issues } : {}) } } : {}) };
    // Bonfire answers with every pending request; Atlas shows the first 40 and says how many there are.
    const all = r.data as { acct?: string; url?: string | null; uri?: string | null }[], raw = all.slice(0, 40);
    return { total: all.length, people: fromAccounts(raw as never).map((p, i) => {
      const acct = fullAcct(raw[i]?.acct), actor = [raw[i]?.uri, raw[i]?.url].find(u => isPublicHttpsUrl(u ?? undefined)) ?? undefined;
      return { ...p, ...(acct ? { acct } : {}), ...(actor ? { actor } : {}) };
    }) };
    }, error => ({ people: [], error }));
  });

/** Accepts or declines someone's request to follow you. */
export const answerFollowRequest = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ accountId: statusId, accept: z.boolean() }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'POST', `/api/v1/follow_requests/${data.accountId}/${data.accept ? 'authorize' : 'reject'}`);
    return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, error: problem(r.status) };
  });

/**
 * Posts Fedizen knows about that match a search (Mastodon v2 search, statuses), as the reader may see them. With
 * Intelligence on, the search is semantic: `related` carries up to four other searches from the person's own AI model
 * (useSearchPosts asks it, on their device or Atlas's server, wherever their key is), and every search runs at once. Posts that match the search itself come first, then those matching more of the other searches, newest first.
 */
export const searchFedizenPosts = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ q: z.string().trim().min(2).max(200), related: z.array(z.string().trim().min(2).max(40)).max(4).default([]) }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; error?: Problem; related?: string[]; missing?: ('search')[] }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { posts: [], error: c.error };
    return witnessedPrivateRead(context.userId, c.token,
      async (): Promise<{ posts: FedizenPost[]; error?: Problem; related?: string[]; missing?: ('search')[] }> => {
    const { fedizenGet } = await import('./fedizen.server');
    const seen = new Set([data.q.toLowerCase()]);
    const related = data.related.filter(t => { const k = t.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    const runs = await Promise.all([data.q, ...related].map(q => fedizenGet(c.token, `/api/v2/search?q=${encodeURIComponent(q)}&type=statuses&limit=20`).catch(() => null)));
    // A current 401/403 from ANY parallel personalized search dominates
    // other 200 responses. Never emit partial posts with a revoked grant.
    const denied = runs.map(r => r?.status).find(status => status === 401 || status === 403);
    if (denied) return { posts: [], error: problem(denied) };
    const first = runs[0];
    if (!first || first.status !== 200) {
      if (!runs.some(r => r?.status === 200)) return { posts: [], error: first ? problem(first.status) : 'unavailable' };
    }
    const score = new Map<string, { status: unknown; exact: boolean; hits: number; at: number }>();
    runs.forEach((r, i) => {
      if (r?.status !== 200) return;
      for (const st of ((r.data[0] as { statuses?: { id: string; created_at?: string }[] } | undefined)?.statuses ?? [])) {
        const cur = score.get(st.id) ?? { status: st, exact: false, hits: 0, at: Date.parse(st.created_at ?? '') || 0 };
        cur.hits += 1; if (i === 0) cur.exact = true;
        score.set(st.id, cur);
      }
    });
    const ranked = [...score.values()].sort((a, b) => Number(b.exact) - Number(a.exact) || b.hits - a.hits || b.at - a.at).slice(0, 30).map(x => x.status);
    // A 200 from one wording does not certify the failed related searches:
    // a partial result may contain visible posts, but it cannot prove that
    // an earlier 403-denied expanded search has recovered. Do not conflate
    // body repopulation with complete provider-source authorization.
    const incomplete = runs.some(r => r?.status !== 200);
    return {
      posts: await withArticleAuthors(fromStatuses(ranked as never), 1500, c.token),
      ...(related.length ? { related } : {}),
      ...(incomplete ? { missing: ['search' as const] } : {}),
    };
    }, error => ({ posts: [], error }));
  });

/* ── Mute, report, who reacted, liked posts, hashtag suggestions ──────────────────────────────────── */

/** The Fedizen account id for a handle, or the id given. */
async function accountIdFor(token: string, v: { accountId?: string; acct?: string }): Promise<string | { error: Problem | 'not-found' }> {
  if (v.accountId) return v.accountId;
  const acct = v.acct ? lookupAcct(v.acct) : null;
  if (!acct) return { error: 'not-found' };
  const { fedizenGet } = await import('./fedizen.server');
  const found = await fedizenGet(token, `/api/v1/accounts/lookup?acct=${encodeURIComponent(acct)}`).catch(() => null);
  if (!found) return { error: 'unavailable' };
  if (found.status === 404 || (found.status === 200 && !found.data.length)) return { error: 'not-found' };
  if (found.status !== 200) return { error: problem(found.status) };
  return fromAccounts(found.data as never)[0]?.id ?? { error: 'not-found' };
}
const who = z.object({ accountId: statusId.optional(), acct: z.string().max(320).optional() }).refine(v => !!v.accountId || !!v.acct, 'who');

/** Mutes or unmutes someone: their posts leave your feeds, and you can still see them on their profile. */
export const muteFedizenAccount = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.and(who).and(z.object({ on: z.boolean() })).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const id = await accountIdFor(c.token, data);
    if (typeof id !== 'string') return { ok: false, error: id.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'POST', `/api/v1/accounts/${id}/${data.on ? 'mute' : 'unmute'}`);
    if (r.status < 200 || r.status >= 300) return { ok: false, error: problem(r.status) };
    (await import('./moderation-cache.server')).forgetModeration(context.userId);
    return { ok: true };
  });

/** People you mute. */
export const getMutedAccounts = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ people: FedizenPerson[]; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { people: [], error: c.error };
    return witnessedPrivateRead(context.userId, c.token, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    // Bonfire lists everyone it silences as muted, and a block silences too (BoundariesApiGraphQL.list_muted_users), so
    // people you block are left out here: they're in Blocked people. Instances are never in either list.
    const [r, blocked] = await Promise.all([
      fedizenGet(c.token, '/api/v1/mutes?limit=80').catch(() => null),
      fedizenGet(c.token, '/api/v1/blocks?limit=80').catch(() => null),
    ]);
    if (r?.status !== 200) return { people: [], error: r ? problem(r.status) : 'unavailable' };
    if (blocked?.status === 401 || blocked?.status === 403)
      return { people: [], error: problem(blocked.status) };
    if (blocked?.status !== 200)
      return { people: [], error: 'unavailable' as const };
    const skip = new Set(fromAccounts(blocked.data as never).map(p => p.id));
    return { people: fromAccounts(r.data as never).filter(p => !skip.has(p.id)) };
    }, error => ({ people: [], error }));
  });

/** Reports an account, and optionally some of its posts, to Fedizen's moderators (Mastodon's report categories). */
export const reportOnFedizen = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.and(who).and(z.object({
    statusIds: z.array(statusId).max(20).default([]),
    comment: z.string().trim().max(1000).default(''),
    category: z.enum(['spam', 'legal', 'violation', 'other']),
    forward: z.boolean().default(false),
  })).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const id = await accountIdFor(c.token, data);
    if (typeof id !== 'string') return { ok: false, error: id.error };
    const { fedizenSend } = await import('./fedizen.server');
    const r = await fedizenSend(c.token, 'POST', '/api/v1/reports', {
      account_id: id, ...(data.statusIds.length ? { status_ids: data.statusIds } : {}), comment: data.comment, category: data.category, forward: data.forward,
    });
    return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, error: problem(r.status) };
  });

/** Who liked or boosted a post (Mastodon favourited_by / reblogged_by). */
export const getWhoReacted = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId, kind: z.enum(['like', 'boost']) }).parse(d))
  .handler(async ({ data, context }): Promise<{ people: (FedizenPerson & { acct?: string; actor?: string })[]; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { people: [], error: c.error };
    return witnessedPrivateRead(context.userId, c.token,
      async (): Promise<{ people: (FedizenPerson & { acct?: string; actor?: string })[]; error?: Problem }> => {
    const { fedizenGet } = await import('./fedizen.server');
    const { fullAcct } = await import('./fedizen-feed');
    const { isPublicHttpsUrl } = await import('./article-author');
    const r = await fedizenGet(c.token, `/api/v1/statuses/${data.statusId}/${data.kind === 'like' ? 'favourited_by' : 'reblogged_by'}?limit=40`).catch(() => null);
    if (!r || r.status !== 200) return { people: [], error: r ? problem(r.status) : 'unavailable' };
    const raw = r.data as { acct?: string; url?: string | null; uri?: string | null }[];
    return { people: fromAccounts(r.data as never).map((p, i) => {
      const acct = fullAcct(raw[i]?.acct), actor = [raw[i]?.uri, raw[i]?.url].find(u => isPublicHttpsUrl(u ?? undefined)) ?? undefined;
      return { ...p, ...(acct ? { acct } : {}), ...(actor ? { actor } : {}) };
    }) };
    }, error => ({ people: [], error }));
  });

/** Posts you liked, newest first (Mastodon /favourites). */
export const getLikedPosts = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId).catch(() => ({ error: 'authorization-unverified' as const }));
    if ('error' in c) return { posts: [], error: c.error };
    return witnessedPrivateRead(context.userId, c.token,
      async (): Promise<{ posts: FedizenPost[]; error?: Problem }> => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, '/api/v1/favourites?limit=40').catch(() => null);
    return r?.status === 200 ? { posts: await withArticleAuthors(fromStatuses(r.data as never).map(p => ({ ...p, liked: true })), 2000, c.token) } : { posts: [], error: r ? problem(r.status) : 'unavailable' };
    }, error => ({ posts: [], error }));
  });

/** Hashtags starting with what's typed after "#" (Mastodon v2 search, hashtags), for the composer. */
/** Hashtags you used in your 40 newest posts, most recent first (at most 20), for the composer. */
export const getRecentHashtags = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ tags: string[] }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    const t = await tokenFor(context.userId);
    if (!t?.account_handle) return { tags: [] };
    const id = await accountIdFor(t.access_token, { acct: t.account_handle });
    if (typeof id !== 'string') return { tags: [] };
    const r = await fedizenGet(t.access_token, `/api/v1/accounts/${id}/statuses?limit=40&exclude_reblogs=true`).catch(() => null);
    if (r?.status !== 200) return { tags: [] };
    const seen = new Map<string, string>();
    for (const st of r.data as { tags?: { name: string }[] | null }[]) for (const tag of st.tags ?? []) {
      const k = tag.name.toLowerCase();
      if (!seen.has(k) && /^[\p{L}\p{N}_]{1,100}$/u.test(tag.name)) seen.set(k, tag.name);
    }
    return { tags: [...seen.values()].slice(0, 20) };
  });

export const suggestHashtags = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ q: z.string().regex(/^[\p{L}\p{N}_]{1,100}$/u) }).parse(d))
  .handler(async ({ data, context }): Promise<{ tags: string[] }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { tags: [] };
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, `/api/v2/search?q=${encodeURIComponent(data.q)}&type=hashtags&limit=8`).catch(() => null);
    const tags = r?.status === 200 ? ((r.data[0] as { hashtags?: { name: string }[] } | undefined)?.hashtags ?? []).map(h => h.name) : [];
    // Those starting with what's typed first, as Mastodon's composer orders them.
    const q = data.q.toLowerCase();
    return { tags: [...new Set(tags)].sort((a, b) => Number(b.toLowerCase().startsWith(q)) - Number(a.toLowerCase().startsWith(q))).slice(0, 8) };
  });
