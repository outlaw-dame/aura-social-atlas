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
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenForObservedConnection, readVerifiedFedizenViewer } = await import('./fedizen.server');
    const connected = await tokenForObservedConnection(context.userId);
    if (!connected) return { connected: false as const, viewer: null };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, connected, async () => {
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
    return authorized.ok ? authorized.value : { connected: true as const, viewer: null };
  });

export const getFedizenStatus = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid() }).strict().parse(d))
  .handler(async ({ data, context }) => {
  assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
  const { tokenForObservedConnection, fedizenConnectionUnavailable } = await import('./fedizen.server');
  const t = await tokenForObservedConnection(context.userId);
  if (!t) return { connected: false, handle: null, canWrite: false, nativeReadEnabled: false };
  const { ownerPersonalRead } = await import('./owner-personal-read.server');
  const authorized = await ownerPersonalRead(context.userId, t, async () => ({
    connected: true, handle: t.account_handle ?? null, canWrite: hasScope(t.scope, 'write'),
    nativeReadEnabled: process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'] === 'verified',
  }));
  return authorized.ok ? authorized.value : fedizenConnectionUnavailable();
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
    try { return { url: await startConnect(context.userId, redirect, context.claims.session_id), error: null }; }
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
    return finishConnect(context.userId, data.code, data.state, context.claims.session_id);
  });

export const disconnectFedizen = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({
    expectedAtlasUserId: z.string().uuid(),
    expectedConsentGeneration: z.string().uuid(),
  }).parse(d))
  .handler(async ({ data, context }) => {
  assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
  const { disconnect } = await import('./fedizen.server');
  const { revoked } = await disconnect(context.userId, data.expectedConsentGeneration);
  // Clear the old Fedizen identity's follow exclusions and relay counts as
  // well as its Home snapshot; the Atlas user may connect another identity.
  (await import('./fedibuzz-follows.server')).forgetRelayFollows(context.userId);
  (await import('./home-keep.server')).forgetHome(context.userId);
  return { ok: true, revoked };
});

/** Direct conversations (Mastodon `GET /api/v1/conversations`, which Bonfire v1.1.0-rc.1 serves) for Messages. */
export type FedizenMessages = { connected: boolean; conversations: FedizenConversation[]; error?: 'expired' | 'unavailable' };
export const getFedizenMessages = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<FedizenMessages> => {
  assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
  const { tokenFor, fedizenGet } = await import('./fedizen.server');
  const t = await tokenFor(context.userId);
  if (!t) return { connected: false, conversations: [] };
  const { beginOwnerReadBatch } = await import('./fedizen-owner-batch-witness.server');
  const ownerBatch = await beginOwnerReadBatch(context.userId, t);
  if (!ownerBatch) return { connected: true, conversations: [], error: 'unavailable' };
  const { withOwnerReadDispatch } = await import('./owner-read-dispatch.server');
  return withOwnerReadDispatch(context.userId, t, ownerBatch, async () => {
    const r = await fedizenGet(t.access_token, '/api/v1/conversations?limit=30', { freshProvider: true });
    if (r.status !== 200) return {
      connected: true, conversations: [], error: r.status === 401 ? 'expired' : 'unavailable',
    };
    // Never decode/return private conversations when another process withdrew
    // this owner grant while the provider request was in flight.
    if (!(await ownerBatch.mayPublish()))
      return { connected: true, conversations: [], error: 'unavailable' };
    return { connected: true, conversations: fromConversations(r.data as never) };
  });
});

export type FedizenHome = {
  connected: boolean;
  /** False for connections made before Atlas asked to act for people: they reconnect once to join groups. */
  canWrite?: boolean;
  /** Verified Fedizen account identifier from the user's own delegated grant. */
  accountHandle: string | null;
  /** Opaque, non-secret consent generation captured for the owner's current
   * provider grant; this is NOT a content-visibility revision (#344). */
  consentGeneration?: string;
  /** Server-authoritative rollout gate; prevents unnecessary native requests while disabled. */
  nativeReadEnabled?: boolean;
  posts: FedizenPost[];
  /** The cursor for the next (older) page of Home, from Fedizen's Link header. */
  next?: string;
  notices: FedizenNotice[];
  error?: 'expired' | 'unavailable';
  /**
   * When these posts were read, if Fedizen didn't answer just now and this is Home as it was then (kept on Atlas's
   * server, home-keep.server.ts, or on this device): the page says how old it is and keeps checking for new posts.
   */
  savedAt?: number;
  /** In the browser only: Home as kept on this device (home-snapshot.ts), shown until Fedizen answers. */
  restored?: true;
};
export const getFedizenHome = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<FedizenHome> => {
  assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
  const { tokenForObservedConnection, fedizenGet } = await import('./fedizen.server');
  const t = await tokenForObservedConnection(context.userId);
  if (!t) return { connected: false, accountHandle: null, nativeReadEnabled: false, posts: [], notices: [] };
  const { beginOwnerReadBatch } = await import('./fedizen-owner-batch-witness.server');
  const ownerBatch = await beginOwnerReadBatch(context.userId, t);
  if (!ownerBatch) return {
    connected: true, accountHandle: t.account_handle,
    nativeReadEnabled: false, posts: [], notices: [], error: 'unavailable',
  };
  const { withOwnerReadDispatch } = await import('./owner-read-dispatch.server');
  return withOwnerReadDispatch(context.userId, t, ownerBatch, async () => {
    // A freshly opened personalized Home needs current provider authorization,
    // not an older Atlas process-microcached response (#344). This costs one
    // provider GET per source on opening, not one GET per rendered status.
    const [home, notes] = await Promise.all([
      fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20', { freshProvider: true }),
      fedizenGet(t.access_token, '/api/v1/notifications?limit=20', { freshProvider: true }),
    ]);
    const error = fedizenReadError(home.status, notes.status);
    // #344: Fedizen has not certified feed-wide content + moderation revisions.
    // Never re-emit a 30-minute process-kept Home on failure: older cached
    // bodies may have been deleted, re-audienced or blocked elsewhere.
    // Any provider authorization denial (including notifications from the
    // same grant) also withholds the entire personalized Home response.
    if (home.status !== 200 || notes.status === 401 || notes.status === 403) {
      return {
        connected: true, accountHandle: t.account_handle, consentGeneration: t.cache_generation,
        canWrite: hasScope(t.scope, 'write'),
        nativeReadEnabled: false,
        posts: [], notices: [], error: error ?? 'unavailable',
      };
    }
    // Posts' extras and notices' faces at the same time (each has its own time budget).
    const [posts, notices] = await Promise.all([
      withArticleAuthors(fromStatuses(home.data as never), 2000, t.access_token),
      withActorAvatars(fromNotifications(notes.data as never)),
    ]);
    if (!(await ownerBatch.mayPublish())) return {
      connected: true, accountHandle: t.account_handle,
      nativeReadEnabled: false, posts: [], notices: [], error: 'unavailable',
    };
    return {
      connected: true,
      accountHandle: t.account_handle, consentGeneration: t.cache_generation,
      canWrite: hasScope(t.scope, 'write'),
      nativeReadEnabled: process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'] === 'verified',
      posts,
      notices,
      ...(home.next ? { next: home.next } : {}),
      error,
    };
  });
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
    const t = await tokenFor(context.userId);
    if (!t) return { groups: [], error: 'not-connected' };
    const { beginOwnerReadBatch } = await import('./fedizen-owner-batch-witness.server');
    const ownerBatch = await beginOwnerReadBatch(context.userId, t);
    if (!ownerBatch) return { groups: [], error: 'unavailable' };
    const { withOwnerReadDispatch } = await import('./owner-read-dispatch.server');
    return withOwnerReadDispatch(context.userId, t, ownerBatch, async () => {
      const types = (FILTER_TYPES[data.filter] ?? []).map(x => `&types%5B%5D=${x}`).join('');
      // #344: reopen notifications under CURRENT Fedizen moderation/visibility,
      // not another request's process-microcached notification bodies.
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
      if (!(await ownerBatch.mayPublish()))
        return { groups: [], error: 'unavailable' };
      return { groups: withFaces, ...(r.next ? { next: r.next } : {}) };
    });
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
    const r = await c.send('POST', `/api/v1/accounts/${id}/${data.on ? 'follow' : 'unfollow'}`);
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
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, '/api/v1/markers?timeline%5B%5D=notifications').catch(() => null);
    if (!r || r.status !== 200) return { lastRead: null, error: r ? problem(r.status) : 'unavailable' };
    const id = (r.data[0] as { notifications?: { last_read_id?: string | null } | null } | undefined)?.notifications?.last_read_id;
    return { lastRead: id && statusId.safeParse(id).success ? id : null };
    });
    return authorized.ok ? authorized.value : { lastRead: null, error: 'unavailable' };
  });

/** Mark notifications read up to this one (Mastodon markers); Fedizen keeps it for every app. */
export const setNotificationMarker = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ lastRead: statusId }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const r = await c.send('POST', '/api/v1/markers', { notifications: { last_read_id: data.lastRead } });
    return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, error: problem(r.status) };
  });

/** Where the reader is in Home (Mastodon markers, kept on Fedizen), and when it was saved, to open there on any device. */
export const getHomeMarker = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ lastRead: string | null; updatedAt: number | null; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { lastRead: null, updatedAt: null, error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, '/api/v1/markers?timeline%5B%5D=home').catch(() => null);
    if (!r || r.status !== 200) return { lastRead: null, updatedAt: null, error: r ? problem(r.status) : 'unavailable' };
    const m = (r.data[0] as { home?: { last_read_id?: string | null; updated_at?: string | null } | null } | undefined)?.home;
    const id = m?.last_read_id;
    const at = m?.updated_at ? Date.parse(m.updated_at) : NaN;
    return { lastRead: id && statusId.safeParse(id).success ? id : null, updatedAt: Number.isFinite(at) ? at : null };
    });
    return authorized.ok ? authorized.value : { lastRead: null, updatedAt: null, error: 'unavailable' };
  });

/** Save where the reader is in Home (Mastodon markers): Fedizen keeps it for every app, its own web app included. */
export const setHomeMarker = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ lastRead: statusId }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const r = await c.send('POST', '/api/v1/markers', { home: { last_read_id: data.lastRead } });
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
    const t = await tokenFor(context.userId);
    if (!t) return { posts: [], error: 'not-connected' };
    const { beginOwnerReadBatch } = await import('./fedizen-owner-batch-witness.server');
    const ownerBatch = await beginOwnerReadBatch(context.userId, t);
    if (!ownerBatch) return { posts: [], error: 'unavailable' };
    const { withOwnerReadDispatch } = await import('./owner-read-dispatch.server');
    return withOwnerReadDispatch(context.userId, t, ownerBatch, async () => {
      // An older cursor is never certified by a current first-page digest.
      // Bypass the per-owner process microcache so every requested older page
      // is fetched under the current provider bearer. Still not a substitute
      // for provider-wide content revision certification (#344).
      const r = await fedizenGet(t.access_token, `/api/v1/timelines/home?limit=20&max_id=${cursor}`, { freshProvider: true }).catch(() => null);
      if (!r || r.status !== 200) return { posts: [], error: r ? problem(r.status) : 'unavailable' };
      // A page the reader hasn't reached yet: link previews' creators within a short budget, so it never waits long.
      const posts = await withArticleAuthors(fromStatuses(r.data as never), 800, t.access_token);
      if (!(await ownerBatch.mayPublish())) return { posts: [], error: 'unavailable' };
      return { posts, ...(r.next ? { next: r.next } : {}) };
    });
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
    const t = await tokenFor(context.userId);
    if (!t) return { posts: [], error: 'not-connected' };
    const { beginOwnerReadBatch } = await import('./fedizen-owner-batch-witness.server');
    const ownerBatch = await beginOwnerReadBatch(context.userId, t);
    if (!ownerBatch) return { posts: [], error: 'unavailable' };
    const { withOwnerReadDispatch } = await import('./owner-read-dispatch.server');
    return withOwnerReadDispatch(context.userId, t, ownerBatch, async () => {
      // This background first-page poll does NOT certify all older windows,
      // but must not reuse a previous process-owned 200 after remote delete,
      // audience change or moderation; upstream 429 stays a refusal (#344).
      const [r, n] = await Promise.all([
        fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20', { freshProvider: true }).catch(() => null),
        fedizenGet(t.access_token, '/api/v1/notifications?limit=20', { freshProvider: true }).catch(() => null),
      ]);
      // A 401/403 on the parallel notifications request invalidates the
      // entire personalized response, even if Home returned 200 (#325).
      if (!r || r.status !== 200 || n?.status === 401 || n?.status === 403)
        return { posts: [], error: n?.status === 401 || n?.status === 403
          ? problem(n.status) : r ? problem(r.status) : 'unavailable' };
      const [posts, notices] = await Promise.all([
        withArticleAuthors(fromStatuses(r.data as never), 1200, t.access_token),
        n?.status === 200 ? withActorAvatars(fromNotifications(n.data as never), 800) : Promise.resolve(null),
      ]);
      if (!(await ownerBatch.mayPublish())) return { posts: [], error: 'unavailable' };
      return { posts, ...(r.next ? { next: r.next } : {}), ...(notices ? { notices } : {}) };
    });
  });

/** Feed enrichment lives in feed-enrich.server.ts (shared with native Bonfire Home); loaded on the server only. */
const enrich = () => import('./feed-enrich.server');
const withArticleAuthors = async (...a: Parameters<typeof import('./feed-enrich.server').withArticleAuthors>) => (await enrich()).withArticleAuthors(...a);
const withActorAvatars = async (...a: Parameters<typeof import('./feed-enrich.server').withActorAvatars>) => (await enrich()).withActorAvatars(...a);
const withArticleAuthorsAndFaces = async (...a: Parameters<typeof import('./feed-enrich.server').withArticleAuthorsAndFaces>) => (await enrich()).withArticleAuthorsAndFaces(...a);
const actorAvatars = async (...a: Parameters<typeof import('./feed-enrich.server').actorAvatars>) => (await enrich()).actorAvatars(...a);

/* ── Saved (Bonfire bookmarks) and Circles (Bonfire circles, as Mastodon Lists) ─────────────────────────── */

type Problem = 'not-connected' | 'needs-permission' | 'expired' | 'unavailable' | 'rate-limited';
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
async function timelinePage(token: string, path: string, max: string | undefined): Promise<{ status: number; posts: FedizenPost[]; next?: string }> {
  const { fedizenGet, PAGE_CURSOR } = await import('./fedizen.server');
  const cursor = max ? encodeURIComponent(max) : undefined;
  if (cursor && !PAGE_CURSOR.test(cursor)) return { status: 400, posts: [] };
  // A personalized tag/list/local page must not inherit a process-cached
  // earlier response across a blocked actor, changed audience or revocation.
  const r = await fedizenGet(token, `${path}${cursor ? `&max_id=${cursor}` : ''}`, { freshProvider: true }).catch(() => null);
  if (!r || r.status !== 200) return { status: r?.status ?? 0, posts: [] };
  return { status: 200, posts: await withArticleAuthors(fromStatuses(r.data as never), cursor ? 800 : 2000, token), ...(r.next ? { next: r.next } : {}) };
}

/** The connection for a personal read or write; writes need a grant that includes `write`. */
async function connection(userId: string, write = false): Promise<
  { error: Problem } | {
    token: string; grant: { access_token: string; cache_generation?: string | null };
    /** Only write=true captures a valid owner/generation. Always false on reads. */
    mayWrite: import('./owner-write-guard.server').OwnerWriteGuard;
    /** Single-attempt REST mutation through this captured grant. No replay. */
    send: (method: 'POST' | 'PUT' | 'DELETE', path: string, body?: Record<string, unknown>) =>
      Promise<{ status: number; data: Record<string, unknown> | null }>;
  }
> {
  const { tokenFor } = await import('./fedizen.server');
  const t = await tokenFor(userId);
  if (!t) return { error: 'not-connected' as const };
  if (write && !hasScope(t.scope, 'write')) return { error: 'needs-permission' as const };
  const { ownerWriteGuard } = await import('./owner-write-guard.server');
  const denyWrite = async () => ({ status: 401, data: null });
  if (!write) return {
    token: t.access_token, grant: t, mayWrite: ownerWriteGuard(null),
    send: denyWrite,
  };
  // Preflight after cached token lookup is NOT enough for delayed writes:
  // capture this exact initial SQL witness and carry its owner/grant epoch.
  const { beginOwnerReadBatch } = await import('./fedizen-owner-batch-witness.server');
  const batch = await beginOwnerReadBatch(userId, t);
  if (!batch) return { error: 'unavailable' as const };
  const mayWrite = ownerWriteGuard(batch);
  // Only this dispatcher may send REST mutations from a personal handler.
  // A prior SQL preflight is NOT an authorization lease after await/queue.
  // A failed postflight refuses to acknowledge a possibly-committed write;
  // it must never trigger an automatic retry.
  const send = async (method: 'POST' | 'PUT' | 'DELETE', path: string, body?: Record<string, unknown>) => {
    const { fedizenSend } = await import('./fedizen.server');
    // The transport performs the canonical check AFTER the actual provider
    // budget wait, next to fetch. Postflight controls acknowledgements.
    const r = await fedizenSend(t.access_token, method, path, body, mayWrite);
    return (await mayWrite()) ? r : denyWrite();
  };
  return { token: t.access_token, grant: t, mayWrite, send };
}

/** Your Fedizen bookmarks, newest first. Each post keeps the audience its author gave it. */
export const getFedizenSaved = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { posts: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, '/api/v1/bookmarks?limit=40', { freshProvider: true });
    return r.status === 200 ? { posts: await withArticleAuthors(fromStatuses(r.data as never).map(p => ({ ...p, bookmarked: true })), 2000, c.token) } : { posts: [], error: problem(r.status) };
    });
    return authorized.ok ? authorized.value : { posts: [], error: 'unavailable' };
  });

/** Bookmark or unbookmark a Fedizen post. */
export const setFedizenSaved = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId: ulid, on: z.boolean() }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; saved: boolean } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const r = await c.send('POST', `/api/v1/statuses/${data.statusId}/${data.on ? 'bookmark' : 'unbookmark'}`);
    if (r.status < 200 || r.status >= 300) return { ok: false, error: problem(r.status) };
    return { ok: true, saved: typeof r.data?.bookmarked === 'boolean' ? r.data.bookmarked : data.on };
  });

/** Like or boost a Fedizen post, or undo it. Answers with what Fedizen now says (flag and count) when it says. */
/**
 * Who may see a post, read now from Fedizen as the reader (GET /api/v1/statuses/:id, past any cache, with the room a
 * waiting person gets). Bonfire's Mastodon API works it out from the post's boundaries
 * (Mappers.Status map_visibility → Controlleds.list_preset_acl_ids_on_object), so this is Fedizen's own answer.
 * Not from the live stream: Bonfire builds streamed statuses "lightweight", without reading boundaries, and calls
 * every one public (bonfire_notify masto_streaming/event_formatter.ex; live.server.ts drops it).
 * Call inside ownerPersonalRead, so the answer belongs to the grant that asked.
 */
type AudienceRead = { ok: true; visibility: z.infer<typeof AUDIENCE> } | { ok: false; error: Problem | 'not-found' | 'audience-unknown' };
async function readAudience(token: string, id: string): Promise<AudienceRead> {
  const { fedizenGet } = await import('./fedizen.server');
  const r = await fedizenGet(token, `/api/v1/statuses/${id}`, { freshProvider: true, foreground: true }).catch(() => null);
  if (!r) return { ok: false, error: 'unavailable' };
  if (r.status === 404) return { ok: false, error: 'not-found' };
  if (r.status !== 200) return { ok: false, error: problem(r.status) };
  const seen = AUDIENCE.safeParse((r.data[0] as { visibility?: unknown } | undefined)?.visibility);
  return seen.success ? { ok: true, visibility: seen.data } : { ok: false, error: 'audience-unknown' };
}

/** Who may see one post (readAudience), for a Reply, Boost or Quote tapped on a card that came without it. */
/** Resolve an article only to its own public Fedizen status, never a sharing post.
 * The client supplies a candidate identifier, not authorization. No remote
 * URL fetch, resolve=true import, or write is performed by this lookup.
 */
export const getFedizenArticleActionTarget = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ articleId: ulid, articleUrl: z.string().max(2048) }).strict().parse(d))
  .handler(async ({ data, context }): Promise<{ post: FedizenPost | null; error?: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { isPublicHttpsUrl } = await import('./article-author');
    if (!isPublicHttpsUrl(data.articleUrl)) return { post: null, error: 'not-found' };
    const c = await connection(context.userId);
    if ('error' in c) return { post: null, error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const { matchesArticleActionTarget } = await import('./article-action-target');
    const { fedizenGet } = await import('./fedizen.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
      const direct = await fedizenGet(c.token, `/api/v1/statuses/${data.articleId}`, { freshProvider: true, foreground: true });
      if (direct.status !== 200 && direct.status !== 404) return { post: null, error: problem(direct.status) };
      let match = direct.data.find(s => matchesArticleActionTarget(s, data.articleUrl));
      if (!match) {
        const q = encodeURIComponent(data.articleUrl);
        if (q.length > 2400) return { post: null, error: 'not-found' as const };
        const search = await fedizenGet(c.token, `/api/v2/search?q=${q}&type=statuses&limit=20`, { freshProvider: true, foreground: true });
        if (search.status !== 200) return { post: null, error: problem(search.status) };
        const hits = ((search.data[0] as { statuses?: unknown[] } | undefined)?.statuses ?? []).filter(s => matchesArticleActionTarget(s, data.articleUrl));
        if (hits.length !== 1) return { post: null, error: 'not-found' as const };
        match = hits[0];
      }
      return { post: fromStatuses([match] as never)[0] ?? null };
    });
    return authorized.ok ? authorized.value : { post: null, error: 'unavailable' };
  });

/** Explicit user-initiated resolution of an already-known public relay post.
 * No bulk lookup, remote URL fetch, federation import, or social mutation.
 * This foundation is inactive until Fedizen interop and strict policy acceptance. */
export const getFedizenRelayActionTarget = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ objectId: z.string().max(2048), actorId: z.string().max(2048), handle: z.string().max(320) }).strict().parse(d))
  .handler(async ({ data, context }): Promise<{ post: FedizenPost | null; error?: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    if (process.env['ATLAS_RELAY_ACTION_TARGET_READ'] !== 'verified') return { post: null, error: 'unavailable' };
    const { validRelayActionCandidate, verifiedRelayActionTarget } = await import('./relay-action-target');
    if (!validRelayActionCandidate(data)) return { post: null, error: 'not-found' };
    const q = encodeURIComponent(data.objectId);
    if (q.length > 2400) return { post: null, error: 'not-found' };
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    const grant = await tokenFor(context.userId);
    if (!grant) return { post: null, error: 'not-connected' };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const { readDiscoveryOwnerPolicy } = await import('./discovery-owner-policy.server');
    const authorized = await ownerPersonalRead(context.userId, grant, async () => {
      const snapshot = await readDiscoveryOwnerPolicy(context.userId, grant);
      if (!snapshot || !snapshot.isCurrent() || snapshot.policy.domainCoverage !== 'complete')
        return { post: null, error: 'unavailable' as const };
      const { compileDiscoveryModeration } = await import('./spotlight-curation');
      if (!compileDiscoveryModeration(snapshot.policy).allowsSources([{ handle: data.handle, actorUrl: data.actorId }], true))
        return { post: null, error: 'not-found' as const };
      const result = await fedizenGet(grant.access_token, `/api/v2/search?q=${q}&type=statuses&limit=20&resolve=false`, { freshProvider: true, foreground: true });
      if (!snapshot.isCurrent()) return { post: null, error: 'unavailable' as const };
      if (result.status !== 200) return { post: null, error: problem(result.status) };
      const target = verifiedRelayActionTarget((result.data[0] as { statuses?: unknown } | undefined)?.statuses, data, snapshot.policy);
      if (!target) return { post: null, error: 'not-found' as const };
      const post = fromStatuses([target] as never)[0];
      if (!post?.statusId || post.statusId !== target.id || post.visibility !== 'public' || !snapshot.isCurrent())
        return { post: null, error: 'not-found' as const };
      return { post };
    });
    return authorized.ok ? authorized.value : { post: null, error: 'unavailable' };
  });

export const getFedizenPostAudience = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId: ulid }).parse(d))
  .handler(async ({ data, context }): Promise<AudienceRead> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, false);
    if ('error' in c) return { ok: false, error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead<AudienceRead>(context.userId, c.grant, async () => {
      return readAudience(c.token, data.statusId);
    });
    return authorized.ok ? authorized.value : { ok: false, error: 'unavailable' };
  });

export const setFedizenReaction = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId: ulid, kind: z.enum(['like', 'boost']), on: z.boolean() }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; on: boolean; count?: number } | { ok: false; error: Problem | 'not-boostable' | 'audience-unknown' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    if (data.kind === 'boost' && data.on) {
      // Only a public or quiet-public post may be boosted (Mastodon's rule; a boost shows the post to the booster's
      // followers). Who may see it is read now from Fedizen as the reader, never taken from the card.
      const { ownerPersonalRead } = await import('./owner-personal-read.server');
      const proof = await ownerPersonalRead<AudienceRead>(context.userId, c.grant, async () => {
      return readAudience(c.token, data.statusId);
    });
      const seen: AudienceRead = proof.ok ? proof.value : { ok: false, error: 'unavailable' };
      if (!seen.ok) return { ok: false, error: seen.error === 'not-found' ? 'unavailable' : seen.error === 'audience-unknown' ? 'audience-unknown' : seen.error };
      if (seen.visibility !== 'public' && seen.visibility !== 'unlisted') return { ok: false, error: 'not-boostable' };
    }
    const verb = data.kind === 'like' ? (data.on ? 'favourite' : 'unfavourite') : (data.on ? 'reblog' : 'unreblog');
    const r = await c.send('POST', `/api/v1/statuses/${data.statusId}/${verb}`);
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
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const q = data.q.replace(/^@/, '').replace(/@$/, '');
    const r = await fedizenGet(c.token, `/api/v1/accounts/search?q=${encodeURIComponent(q)}&limit=6`).catch(() => null);
    if (!r || r.status !== 200) return { people: [], error: r ? problem(r.status) : 'unavailable' };
    return { people: fromAccounts(r.data as never).slice(0, 6) };
    });
    return authorized.ok ? authorized.value : { people: [], error: 'unavailable' };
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
    const t = await tokenFor(context.userId);
    if (!t) return { circles: [], canWrite: false, describable: false, error: 'not-connected' };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, t, async () => {
    const canWrite = hasScope(t.scope, 'write');
    try {
      const { readMyCircles } = await import('./fedizen-circles.server');
      return { circles: await readMyCircles(t.access_token), canWrite, describable: true };
    } catch { /* GraphQL couldn't answer: names from REST */ }
    const r = await fedizenGet(t.access_token, '/api/v1/lists');
    return r.status === 200 ? { circles: fromLists(r.data as never), canWrite, describable: false } : { circles: [], canWrite, describable: false, error: problem(r.status) };
    });
    return authorized.ok ? authorized.value : { circles: [], canWrite: false, describable: false, error: 'unavailable' };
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
      if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
      const circle = await saveCircle(c.token, { ...(data.id ? { id: data.id } : {}), title: data.title, summary: data.summary }, c.mayWrite);
      if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
      return { ok: true, circle };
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
    const c = await connection(context.userId);
    if ('error' in c) return { audiences: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead<{ audiences: import('./fedizen-circles').FedizenAudience[]; error?: Problem }>(context.userId, c.grant, async () => {
    try {
      const { readMyAudiences } = await import('./fedizen-circles.server');
      return { audiences: await readMyAudiences(c.token) };
    } catch {
      return { audiences: [], error: 'unavailable' };
    }
    });
    return authorized.ok ? authorized.value : { audiences: [], error: 'unavailable' };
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
    const c = await connection(context.userId);
    if ('error' in c) return { people: [], followsYou: null, error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, `/api/v1/lists/${data.id}/accounts?limit=80`);
    if (r.status !== 200) return { people: [], followsYou: null, error: problem(r.status) };
    const people = fromAccounts(r.data as never);
    const { followersAmong } = await import('./fedizen-circles');
    const ids = people.map(p => p.id).filter(id => /^[A-Za-z0-9_-]{1,64}$/.test(id));
    const chunks = Array.from({ length: Math.ceil(ids.length / 40) }, (_, i) => ids.slice(i * 40, i * 40 + 40));
    const answers = await Promise.all(chunks.map(chunk => fedizenGet(c.token, `/api/v1/accounts/relationships?${chunk.map(id => `id%5B%5D=${id}`).join('&')}`).catch(() => null)));
    const followsYou = answers.every(a => a?.status === 200) ? answers.flatMap((a, i) => followersAmong(a!.data, chunks[i])) : null;
    return { people, followsYou };
    });
    return authorized.ok ? authorized.value : { people: [], followsYou: null, error: 'unavailable' };
  });

/** Create, rename or delete a circle. */
export const changeFedizenCircle = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ action: z.enum(['create', 'rename', 'delete']), id: ulid.optional(), title: z.string().trim().min(1).max(100).optional() })
    .refine(v => (v.action === 'create' ? !!v.title && !v.id : v.action === 'rename' ? !!v.id && !!v.title : !!v.id && !v.title)).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; circle?: FedizenCircle } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const r = data.action === 'create' ? await c.send('POST', '/api/v1/lists', { title: data.title })
      : data.action === 'rename' ? await c.send('PUT', `/api/v1/lists/${data.id}`, { title: data.title })
      : await c.send('DELETE', `/api/v1/lists/${data.id}`);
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
    const { fedizenGet } = await import('./fedizen.server');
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
    const r = await c.send(data.remove ? 'DELETE' : 'POST', `/api/v1/lists/${data.id}/accounts`, { account_ids: [accountId!] });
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
    const t = await tokenFor(context.userId);
    if (!t) return { people: [], canWrite: false, error: 'not-connected' };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, t, async () => {
    const r = await fedizenGet(t.access_token, '/api/v1/blocks?limit=80', { freshProvider: true });
    const canWrite = hasScope(t.scope, 'write');
    return r.status === 200 ? { people: fromAccounts(r.data as never), canWrite } : { people: [], canWrite, error: problem(r.status) };
    });
    return authorized.ok ? authorized.value : { people: [], canWrite: false, error: 'unavailable' };
  });

/** Block someone by handle (looked up on Fedizen), or unblock them by account id. */
export const changeFedizenBlock = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ block: z.string().trim().min(1).max(320).optional(), unblock: ulid.optional() }).refine(v => !!v.block !== !!v.unblock).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; person?: FedizenPerson } | { ok: false; error: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { fedizenGet } = await import('./fedizen.server');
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
    const r = await c.send('POST', `/api/v1/accounts/${accountId}/${data.block ? 'block' : 'unblock'}`);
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
export const getForYou = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ older: forYouCursors.optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: ForYouPost[]; tags: string[]; groups: string[]; missing: ('following' | 'tags' | 'groups')[]; next?: ForYouCursors; error?: Problem; tagCoverage?: import('./for-you-tag-window').ForYouTagCoverage }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { posts: [], tags: [], groups: [], missing: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead<{ posts: ForYouPost[]; tags: string[]; groups: string[]; missing: ('following' | 'tags' | 'groups')[]; next?: ForYouCursors; error?: Problem; tagCoverage?: import('./for-you-tag-window').ForYouTagCoverage }>(context.userId, c.grant, async () => {
    if (data.older) return olderForYou(c.token, data.older);
    const [{ fedizenGet }, { joinedGroups, popularInGroups }, { rankForYou, fromGroupPost }] = await Promise.all([import('./fedizen.server'), import('./groups.server'), import('./feed-types')]);
    const missing: ('following' | 'tags' | 'groups')[] = [];
    const [home, followed, joined] = await Promise.all([
      fedizenGet(c.token, '/api/v1/timelines/home?limit=20', { freshProvider: true }),
      fedizenGet(c.token, '/api/v1/followed_tags?limit=200', { freshProvider: true }),
      joinedGroups(context.userId).catch(() => null),
    ]);
    // A single provider 401/403 is an authorization veto across this
    // personalized aggregate. Never publish the successful parallel source
    // bodies under an owner grant whose scope is now refused (#344/#325).
    for (const status of [home.status, followed.status]) {
      if (status === 401 || status === 403)
        return { posts: [], tags: [], groups: [], missing: [],
          error: status === 401 ? 'expired' : 'needs-permission' };
    }
    if (home.status !== 200) missing.push('following');
    const {planForYouTagWindow}=await import('./for-you-tag-window');
    const tagWindow=followed.status===200?planForYouTagWindow(followed.data,context.userId,Date.now(),!!followed.next):null;
    const tags=tagWindow?.tags??[];
    if (followed.status !== 200) missing.push('tags');
    const [tagFeeds, popular] = await Promise.all([
      Promise.all(tags.map(async tag => {
        // One tag that can't be read leaves the others, and the rest of For You, untouched.
        const r = await fedizenGet(c.token, `/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=10`, { freshProvider: true }).catch(() => null);
        return { tag, status: r?.status ?? 0, ok: r?.status === 200, posts: r?.status === 200 ? fromStatuses(r.data as never) : [], next: r?.status === 200 ? r.next : undefined };
      })),
      joined ? popularInGroups(joined.groups.map(g => g.id)).catch(() => null) : Promise.resolve(null),
    ]);
    const tagDenial = tagFeeds.find(t => t.status === 401 || t.status === 403)?.status;
    if (tagDenial) return { posts: [], tags: [], groups: [], missing: [],
      error: tagDenial === 401 ? 'expired' : 'needs-permission' };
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
    return { posts: withAuthors as ForYouPost[], tags, groups: (joined?.groups ?? []).map(g => g.name), missing, ...(tagWindow?{tagCoverage:tagWindow.coverage}:{}), ...(next ? { next } : {}) };
    });
    return authorized.ok ? authorized.value : { posts: [], tags: [], groups: [], missing: [], error: 'unavailable' };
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
async function olderForYou(token: string, older: ForYouCursors): Promise<{ posts: ForYouPost[]; tags: string[]; groups: string[]; missing: ('following' | 'tags' | 'groups')[]; next?: ForYouCursors; error?: Problem }> {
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
  const providerDenial = [home?.status, ...tagFeeds.map(t => t.status)]
    .find(status => status === 401 || status === 403);
  if (providerDenial) return { posts: [], tags: [], groups: [], missing: [],
    error: providerDenial === 401 ? 'expired' : 'needs-permission' };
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
    const c = await connection(context.userId);
    if ('error' in c) return { tags: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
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
    });
    return authorized.ok ? authorized.value : { tags: [], error: 'unavailable' };
  });

/** Follow or unfollow a hashtag from the person's Fedizen account, as Mastodon does: one tap on the tag's page. */
export const setTagFollow = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ tag: z.string().regex(/^[\p{L}\p{N}_]{1,100}$/u), on: z.boolean() }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; following: boolean } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
    const r = await c.send('POST', `/api/v1/tags/${encodeURIComponent(data.tag)}/${data.on ? 'follow' : 'unfollow'}`);
    if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
    // Unfollowing a tag Fedizen has never seen answers 404: either way, it isn't followed.
    const notFound = !data.on && r.status === 404;
    if (!notFound && (r.status < 200 || r.status >= 300)) return { ok: false, error: problem(r.status) };
    // Behind the scenes, the tag's FediBuzz relay too, so posts with it from across the fediverse reach Fedizen
    // (fedibuzz-follows.server.ts). Best effort: the hashtag follow stands whether or not the relay answers.
    await tagRelayFollow(context.userId, c.token, data.tag, data.on, c.mayWrite);
    // A native tag follow may have committed; do not acknowledge success
    // after a concurrent grant withdrawal, nor retry any relay follow.
    if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
    return { ok: true, following: notFound ? false : typeof r.data?.following === 'boolean' ? r.data.following : data.on };
  });

async function tagRelayFollow(userId: string, token: string, tag: string, on: boolean,
  mayWrite: import('./owner-write-guard.server').OwnerWriteGuard) {
  if (!(await mayWrite())) return;
  const [{ tagRelay }, f, { fedizenGet }] = await Promise.all([import('./fedibuzz'), import('./fedibuzz-follows.server'), import('./fedizen.server')]);
  const relay = tagRelay(tag);
  if (relay && on) await f.followRelay(token, relay, true, mayWrite).catch(() => 'failed');
  // Unfollowed: its relay goes too, unless another followed hashtag brings this one in as a spelling of itself.
  if (relay && !on && !(await f.neededAsSpelling(userId, relay.key))) await f.followRelay(token, relay, false, mayWrite).catch(() => 'failed');
  // Its other spellings (#PS5 → #PS5Pro, #PlayStation5) come and go with it (tag-variants.ts).
  if (on) await f.followSpellings(userId, token, tag, mayWrite).catch(() => []);
  else {
    const r = await fedizenGet(token, '/api/v1/followed_tags?limit=200').catch(() => null);
    const followed = r?.status === 200 ? (r.data as { name: string }[]).map(x => x.name.replace(/^#/, '')) : [];
    await f.unfollowSpellings(userId, token, tag, followed, mayWrite).catch(() => undefined);
  }
  if (await mayWrite()) f.forgetRelayFollows(userId);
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
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, t, async () => {
    const { relayFollows } = await import('./fedibuzz-follows.server');
    const r = await relayFollows(context.userId, t.access_token, t.account_handle);
    return { count: r.relays.length, complete: r.complete };
    });
    return authorized.ok ? authorized.value : { count: 0, complete: false, error: 'unavailable' };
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
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, t, async () => {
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
    return authorized.ok ? authorized.value : { handles: [], complete: false, error: 'unavailable' };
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
    const [{ beginOwnerReadBatch }, { ownerWriteGuard }] = await Promise.all([
      import('./fedizen-owner-batch-witness.server'), import('./owner-write-guard.server'),
    ]);
    const batch = await beginOwnerReadBatch(context.userId, t);
    if (!batch) return { followed: 0, error: 'unavailable' };
    const mayWrite = ownerWriteGuard(batch);
    const f = await import('./fedibuzz-follows.server');
    const [tags, follows] = await Promise.all([
      fedizenGet(t.access_token, '/api/v1/followed_tags?limit=200').catch(() => null),
      f.relayFollows(context.userId, t.access_token, t.account_handle),
    ]);
    if (!tags || tags.status !== 200 || !follows.complete) return { followed: 0 };
    if (!(await mayWrite())) return { followed: 0, error: 'unavailable' };
    const names = (tags.data as { name: string }[]).map(x => x.name.replace(/^#/, ''));
    let followed = 0;
    for (const relay of f.missingTagRelays(names, follows)) {
      if (!(await mayWrite())) return { followed: 0, error: 'unavailable' };
      const state = await f.followRelay(t.access_token, relay, true, mayWrite).catch(() => 'failed' as const);
      if (state === 'following' || state === 'requested') followed++;
    }
    // Hashtags followed before Atlas looked for their other spellings: a few at a time.
    const stored = await f.storedVariants(context.userId);
    for (const name of names.filter(n => !stored.has(n.toLowerCase())).slice(0, 3)) {
      if (!(await mayWrite())) return { followed: 0, error: 'unavailable' };
      followed += (await f.followSpellings(context.userId, t.access_token, name, mayWrite).catch(() => [])).length;
    }
    if (!(await mayWrite())) return { followed: 0, error: 'unavailable' };
    if (followed) f.forgetRelayFollows(context.userId);
    return { followed };
  });

/** A hashtag's feed as the person sees it on Fedizen: the posts using it that they may see and act on (Bonfire applies
 *  each post's audience to their account). */
export const getFedizenTagFeed = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ tag: z.string().regex(/^[\p{L}\p{N}_]{1,100}$/u), max: cursorInput.optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; next?: string; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { posts: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const r = await timelinePage(c.token, `/api/v1/timelines/tag/${encodeURIComponent(data.tag)}?limit=20`, data.max);
    if (r.status !== 200) return { posts: [], error: r.status ? problem(r.status) : 'unavailable' };
    return { posts: r.posts, ...(r.next ? { next: r.next } : {}) };
    });
    return authorized.ok ? authorized.value : { posts: [], error: 'unavailable' };
  });

/** Fedizen's Local timeline (its own members' public posts) as the person reads it, so each post can be acted on;
 *  older pages by the Link cursor. Signed out or not connected, Feeds shows the public GraphQL feed instead. */
export const getFedizenLocal = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ max: cursorInput.optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; next?: string; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { posts: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const r = await timelinePage(c.token, '/api/v1/timelines/local?limit=20', data.max);
    if (r.status !== 200) return { posts: [], error: r.status ? problem(r.status) : 'unavailable' };
    return { posts: r.posts, ...(r.next ? { next: r.next } : {}) };
    });
    return authorized.ok ? authorized.value : { posts: [], error: 'unavailable' };
  });

/** A circle's feed: posts from the people in it (Bonfire serves circles as Mastodon lists). */
export const getCircleFeed = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ id: ulid, max: cursorInput.optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; next?: string; error?: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { posts: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead<{ posts: FedizenPost[]; next?: string; error?: Problem | 'not-found' }>(context.userId, c.grant, async () => {
    const r = await timelinePage(c.token, `/api/v1/timelines/list/${data.id}?limit=20`, data.max);
    if (r.status === 404) return { posts: [], error: 'not-found' };
    if (r.status !== 200) return { posts: [], error: r.status ? problem(r.status) : 'unavailable' };
    return { posts: r.posts, ...(r.next ? { next: r.next } : {}) };
    });
    return authorized.ok ? authorized.value : { posts: [], error: 'unavailable' };
  });


/** What Fedizen takes in a post: its upload size limits (capped by what Atlas relays) and length. */
export const getFedizenComposeLimits = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<ComposeLimits> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return DEFAULT_LIMITS;
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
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
    return authorized.ok ? authorized.value : DEFAULT_LIMITS;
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
    if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
    const r = await fedizenUpload(c.token, data.file, data.name, data.description, limit, c.mayWrite);
    if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
    if (!r.id) return { ok: false, error: r.status === 413 ? 'too-large' : r.status === 422 ? 'unsupported' : problem(r.status) };
    return { ok: true, id: r.id, ...(r.preview ? { preview: r.preview } : {}) };
  });

const AUDIENCE = z.enum(['public', 'unlisted', 'private', 'direct']);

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
  .handler(async ({ data, context }): Promise<{ ok: true; url?: string; id?: string } | { ok: false; error: Problem | 'reply-audience-unknown' | 'reply-too-wide' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    if (data.inReplyToId) {
      // Who may see what this answers, read now from Fedizen as the reader and never taken from the card: a reply may
      // not reach wider than its post (a mentioned-only post's reply stays mentioned-only). No answer, no reply.
      const { fedizenGet } = await import('./fedizen.server');
      const { AUDIENCE_REACH } = await import('./post-actions');
      const { ownerPersonalRead } = await import('./owner-personal-read.server');
      const proof = await ownerPersonalRead(context.userId, c.grant, () =>
        fedizenGet(c.token, `/api/v1/statuses/${data.inReplyToId}`, { freshProvider: true, foreground: true }));
      const parent = proof.ok ? proof.value : null;
      if (parent?.status === 429) return { ok: false, error: 'rate-limited' };
      const seen = parent?.status === 200 ? AUDIENCE.safeParse((parent.data[0] as { visibility?: unknown } | undefined)?.visibility) : null;
      if (!seen?.success) return { ok: false, error: 'reply-audience-unknown' };
      if (AUDIENCE_REACH[data.visibility] > AUDIENCE_REACH[seen.data]) return { ok: false, error: 'reply-too-wide' };
    }
    const media = data.mediaIds.length > 0;
    const r = await c.send('POST', '/api/v1/statuses', {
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
      // Saved-audience lookup may have awaited Fedizen for seconds. Never
      // dispatch createPost using an older grant from another replica.
      const r = await requestBonfireGraphQL({
        operation: 'mutation', document: CREATE_POST_DOCUMENT, accessToken: c.token,
        authorizeMutation: c.mayWrite,
        variables: {
          postContent: { htmlBody: data.text, ...(data.cw ? { summary: data.cw } : {}) },
          boundary, permissions: quotePermissions(quotes, data.visibility === 'local' ? 'local' : 'everyone'),
          ...(data.quoteId ? { quoteId: data.quoteId } : {}),
          ...(data.mediaIds.length ? { uploadedMedia: data.mediaIds } : {}),
        },
        validate: v => z.object({ createPost: z.object({ id: z.string().max(64), activity: z.object({ canonicalUri: z.string().max(2048).nullish() }).nullish() }) }).parse(v).createPost,
      });
      // The remote create may already have committed: never retry it, and
      // do not acknowledge a different owner/generation after disconnect.
      if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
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
        authorizeMutation: c.mayWrite,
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
    // A concurrent disconnect after createPost cannot authorize a second
    // GraphQL grants request or a success acknowledgement.
    if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
    const id = /^[A-Za-z0-9_-]{1,64}$/.test(created.id) ? created.id : undefined;
    const url = created.activity?.canonicalUri && /^https:\/\/fedizen\.net\//.test(created.activity.canonicalUri) ? created.activity.canonicalUri : undefined;
    let shared: 'confirmed' | 'missing' | 'unknown' = 'unknown';
    if (id) {
      try {
        if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
        const grants = await requestBonfireGraphQL({
          operation: 'query', document: POST_GRANTS_DOCUMENT, accessToken: c.token, variables: { id },
          validate: v => z.object({ post: z.object({ permissionGrants: z.array(z.object({ permission: z.string(), can: z.array(z.object({ id: z.string() })).nullish() })).nullish() }).nullable() }).parse(v).post?.permissionGrants,
        });
        shared = circleReadCheck(grants, circleIds);
      } catch { /* posted; whether the circles can read it is unknown */ }
    }
    if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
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
      if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
      const r = await fedizenUpload(c.token, gif, `${data.slug}.gif`, data.description, limit, c.mayWrite);
      if (!(await c.mayWrite())) return { ok: false, error: 'unavailable' };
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
    const r = await c.send('DELETE', `/api/v1/statuses/${data.statusId}`);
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
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead<{ ok: true; text: string; cw: string } | { ok: false; error: Problem | 'not-found' }>(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const { htmlToParagraphs } = await import('./spotlight');
    const r = await fedizenGet(c.token, `/api/v1/statuses/${data.statusId}/source`).catch(() => null);
    const src = r?.status === 200 ? r.data[0] as { text?: string; spoiler_text?: string | null } | undefined : undefined;
    if (!src) return { ok: false, error: r?.status === 404 ? 'not-found' : problem(r?.status ?? 503) };
    const raw = src.text ?? '';
    const text = /<[a-z][^>]*>/i.test(raw) ? htmlToParagraphs(raw).join('\n\n') : raw;
    return { ok: true, text, cw: (src.spoiler_text ?? '').trim() };
    });
    return authorized.ok ? authorized.value : { ok: false, error: 'unavailable' };
  });

/** Edits the text and content warning of one of your own posts (Mastodon PUT /statuses/:id; Bonfire update_status). */
export const editFedizenPost = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId, text: z.string().trim().max(MAX_TEXT), cw: z.string().trim().max(MAX_CW).default('') })
    .refine(p => p.text.length > 0 || p.cw.length > 0, 'empty post').parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem | 'not-found' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const r = await c.send('PUT', `/api/v1/statuses/${data.statusId}`, { status: data.text, spoiler_text: data.cw });
    return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, error: r.status === 404 ? 'not-found' : problem(r.status) };
  });

/** Votes in a poll by option index, and answers the poll's counts after the vote. */
export const voteOnFedizenPoll = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ pollId: statusId, choices: z.array(z.number().int().min(0).max(99)).min(1).max(100) }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; poll?: FediPoll } | { ok: false; error: Problem | 'closed' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const r = await c.send('POST', `/api/v1/polls/${data.pollId}/votes`, { choices: [...new Set(data.choices)] });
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
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, `/api/v1/polls/${data.pollId}`).catch(() => null);
    return { poll: r?.status === 200 ? pollOf(r.data[0] as never) : null };
    });
    return authorized.ok ? authorized.value : { poll: null };
  });

/**
 * A post and its conversation, as the reader may see it on Fedizen: the post itself, the posts above it and every
 * reply under it (Mastodon /statuses/:id and /statuses/:id/context; Bonfire reads its own reply tree, so replies it
 * hasn't fetched from other servers aren't there yet). Arranged in the browser (thread.ts).
 */
export const getFedizenThread = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId, refresh: z.boolean().optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ post: FedizenPost | null; ancestors: FedizenPost[]; descendants: FedizenPost[]; capped?: true; slow?: true; error?: Problem | 'not-found'; stale?: { ageMs: number }; retryInMs?: number }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const empty = { post: null, ancestors: [], descendants: [] };
    const c = await connection(context.userId);
    if ('error' in c) return { ...empty, error: c.error };
    const { fedizenGet, fedizenRoomIn } = await import('./fedizen.server');
    const { beginOwnerReadBatch } = await import('./fedizen-owner-batch-witness.server');
    const ownerBatch = await beginOwnerReadBatch(context.userId, c.grant);
    // An old bearer captured on a different worker must not start a NEW
    // private conversation request after the canonical grant was withdrawn.
    if (!ownerBatch) return { ...empty, error: 'unavailable' };
    const { withOwnerReadDispatch } = await import('./owner-read-dispatch.server');
    return withOwnerReadDispatch(context.userId, c.grant, ownerBatch, async () => {
      // Opening a conversation is what the reader is waiting on: it may use the whole of Atlas's minute with Fedizen
      // and wait for room (fedizen-instance-budget.ts). Checking an open one for new replies is ordinary work.
      const opts = data.refresh ? {} : { foreground: true };
      const [one, ctx] = await Promise.all([
        fedizenGet(c.token, `/api/v1/statuses/${data.statusId}`, { ...opts, freshProvider: true }).catch(() => null),
        fedizenGet(c.token, `/api/v1/statuses/${data.statusId}/context`, { ...opts, freshProvider: true }).catch(() => null),
      ]);
      // `slow`: Fedizen didn't answer within fedizenGet's time limit (or couldn't be reached), rather than refusing.
      const slow = (r: Awaited<ReturnType<typeof fedizenGet>> | null) => !r || r.failure === 'unreachable';
      // Refused for now (Fedizen's limit, or Atlas's share of it spent): when to try again, so the page waits for room.
      const retryInMs = [one, ctx].some(r => r?.status === 429) ? Math.min(60_000, Math.max(2_000, fedizenRoomIn('ordinary'))) : undefined;
      // #344: an older Atlas-kept thread has no Fedizen-wide revision,
      // so an upstream outage/429 is NOT permission to republish its replies.
      const fallback = (error: Problem | 'not-found', isSlow: boolean) => ({
        ...empty, error,
        ...(isSlow ? { slow: true as const } : {}),
        ...(retryInMs ? { retryInMs } : {}),
      });
      if (one?.status === 404) return { ...empty, error: 'not-found' as const };
      if (!one || one.status !== 200) return fallback(!one ? 'unavailable' : problem(one.status), slow(one));
      const [post] = fromStatuses(one.data as never);
      if (!post) return { ...empty, error: 'not-found' };
      if (ctx?.status !== 200) {
        // A provider refusal invalidates even a successful parallel post read.
        if (ctx?.status === 401 || ctx?.status === 403)
          return { ...empty, error: problem(ctx.status) };
        // A fresh 200 status is usable, but NEVER blend it with previously
        // retained replies whose deletion/moderation/audience cannot be proven.
        const [fresh] = await withArticleAuthorsAndFaces([post], 1500);
        if (!(await ownerBatch.mayPublish()))
          return { ...empty, error: 'unavailable' };
        return { ...empty, post: fresh, error: 'unavailable' as const,
          ...(slow(ctx) ? { slow: true as const } : {}),
          ...(retryInMs ? { retryInMs } : {}) };
      }
      const raw = ctx.data[0] as { ancestors: never[]; descendants: never[] };
      const all = await withArticleAuthorsAndFaces([post, ...fromStatuses(raw.ancestors), ...fromStatuses(raw.descendants)], 1500);
      const n = raw.ancestors.length;
      // Fedizen sends at most CONTEXT_REPLY_LIMIT replies and no way to ask for more: say so when it may have stopped there.
      const { CONTEXT_REPLY_LIMIT } = await import('./thread-limits');
      const capped = raw.descendants.length >= CONTEXT_REPLY_LIMIT;
      const whole = { post: all[0]!, ancestors: all.slice(1, 1 + n), descendants: all.slice(1 + n), ...(capped ? { capped: true as const } : {}) };
      if (!(await ownerBatch.mayPublish()))
        return { ...empty, error: 'unavailable' };
      return whole;
    });
  });

/** People asking to follow you: a locked account approves each one (Mastodon /follow_requests). */
export const getFollowRequests = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ people: (FedizenPerson & { acct?: string; actor?: string })[]; total?: number; error?: Problem; detail?: { status: number; failure?: FedizenReadFailure; issues?: FedizenReadIssue[] } }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { people: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const { fullAcct } = await import('./fedizen-feed');
    const { isPublicHttpsUrl } = await import('./article-author');
    const r = await fedizenGet(c.token, '/api/v1/follow_requests?limit=40', { freshProvider: true }).catch(() => null);
    // The status and kind of failure go back with the error (no content), so a failing read can be told apart from the page.
    if (!r || r.status !== 200) return { people: [], error: r ? problem(r.status) : 'unavailable', ...(r ? { detail: { status: r.status, failure: r.failure, ...(r.issues ? { issues: r.issues } : {}) } } : {}) };
    // Bonfire answers with every pending request; Atlas shows the first 40 and says how many there are.
    const all = r.data as { acct?: string; url?: string | null; uri?: string | null }[], raw = all.slice(0, 40);
    return { total: all.length, people: fromAccounts(raw as never).map((p, i) => {
      const acct = fullAcct(raw[i]?.acct), actor = [raw[i]?.uri, raw[i]?.url].find(u => isPublicHttpsUrl(u ?? undefined)) ?? undefined;
      return { ...p, ...(acct ? { acct } : {}), ...(actor ? { actor } : {}) };
    }) };
    });
    return authorized.ok ? authorized.value : { people: [], error: 'unavailable' };
  });

/** Accepts or declines someone's request to follow you. */
export const answerFollowRequest = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ accountId: statusId, accept: z.boolean() }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { ok: false; error: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId, true);
    if ('error' in c) return { ok: false, error: c.error };
    const r = await c.send('POST', `/api/v1/follow_requests/${data.accountId}/${data.accept ? 'authorize' : 'reject'}`);
    return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, error: problem(r.status) };
  });

/**
 * Posts Fedizen knows about that match a search (Mastodon v2 search, statuses), as the reader may see them. With
 * Intelligence on, the search is semantic: `related` carries up to four other searches from the person's own AI model
 * (useSearchPosts asks it, on their device or Atlas's server, wherever their key is), and every search runs at once. Posts that match the search itself come first, then those matching more of the other searches, newest first.
 */
export const searchFedizenPosts = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ q: z.string().trim().min(2).max(200), related: z.array(z.string().trim().min(2).max(40)).max(4).default([]) }).parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; error?: Problem; related?: string[] }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { posts: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const seen = new Set([data.q.toLowerCase()]);
    const related = data.related.filter(t => { const k = t.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    const runs = await Promise.all([data.q, ...related].map(q => fedizenGet(c.token, `/api/v2/search?q=${encodeURIComponent(q)}&type=statuses&limit=20`).catch(() => null)));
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
    return { posts: await withArticleAuthors(fromStatuses(ranked as never), 1500, c.token), ...(related.length ? { related } : {}) };
    });
    return authorized.ok ? authorized.value : { posts: [], error: 'unavailable' };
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
    const r = await c.send('POST', `/api/v1/accounts/${id}/${data.on ? 'mute' : 'unmute'}`);
    if (r.status < 200 || r.status >= 300) return { ok: false, error: problem(r.status) };
    (await import('./moderation-cache.server')).forgetModeration(context.userId);
    return { ok: true };
  });

/** People you mute. */
export const getMutedAccounts = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ people: FedizenPerson[]; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { people: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    // Bonfire lists everyone it silences as muted, and a block silences too (BoundariesApiGraphQL.list_muted_users), so
    // people you block are left out here: they're in Blocked people. Instances are never in either list.
    const [r, blocked] = await Promise.all([
      fedizenGet(c.token, '/api/v1/mutes?limit=80', { freshProvider: true }).catch(() => null),
      fedizenGet(c.token, '/api/v1/blocks?limit=80', { freshProvider: true }).catch(() => null),
    ]);
    if (r?.status !== 200) return { people: [], error: r ? problem(r.status) : 'unavailable' };
    const skip = new Set(blocked?.status === 200 ? fromAccounts(blocked.data as never).map(p => p.id) : []);
    return { people: fromAccounts(r.data as never).filter(p => !skip.has(p.id)) };
    });
    return authorized.ok ? authorized.value : { people: [], error: 'unavailable' };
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
    const r = await c.send('POST', '/api/v1/reports', {
      account_id: id, ...(data.statusIds.length ? { status_ids: data.statusIds } : {}), comment: data.comment, category: data.category, forward: data.forward,
    });
    return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, error: problem(r.status) };
  });

/** Who liked or boosted a post (Mastodon favourited_by / reblogged_by). */
export const getWhoReacted = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ statusId, kind: z.enum(['like', 'boost']) }).parse(d))
  .handler(async ({ data, context }): Promise<{ people: (FedizenPerson & { acct?: string; actor?: string })[]; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { people: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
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
    });
    return authorized.ok ? authorized.value : { people: [], error: 'unavailable' };
  });

/** Posts you liked, newest first (Mastodon /favourites). */
export const getLikedPosts = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { posts: [], error: c.error };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, '/api/v1/favourites?limit=40', { freshProvider: true }).catch(() => null);
    return r?.status === 200 ? { posts: await withArticleAuthors(fromStatuses(r.data as never).map(p => ({ ...p, liked: true })), 2000, c.token) } : { posts: [], error: r ? problem(r.status) : 'unavailable' };
    });
    return authorized.ok ? authorized.value : { posts: [], error: 'unavailable' };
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
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, t, async () => {
    const id = await accountIdFor(t.access_token, { acct: t.account_handle ?? undefined });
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
    return authorized.ok ? authorized.value : { tags: [] };
  });

export const suggestHashtags = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ q: z.string().regex(/^[\p{L}\p{N}_]{1,100}$/u) }).parse(d))
  .handler(async ({ data, context }): Promise<{ tags: string[] }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const c = await connection(context.userId);
    if ('error' in c) return { tags: [] };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, c.grant, async () => {
    const { fedizenGet } = await import('./fedizen.server');
    const r = await fedizenGet(c.token, `/api/v2/search?q=${encodeURIComponent(data.q)}&type=hashtags&limit=8`).catch(() => null);
    const tags = r?.status === 200 ? ((r.data[0] as { hashtags?: { name: string }[] } | undefined)?.hashtags ?? []).map(h => h.name) : [];
    // Those starting with what's typed first, as Mastodon's composer orders them.
    const q = data.q.toLowerCase();
    return { tags: [...new Set(tags)].sort((a, b) => Number(b.toLowerCase().startsWith(q)) - Number(a.toLowerCase().startsWith(q))).slice(0, 8) };
    });
    return authorized.ok ? authorized.value : { tags: [] };
  });

/**
 * Your own activity on Fedizen for your profile: your posts, quote posts, replies and boosts, newest first, 20 at a
 * time (Mastodon's `accounts/:id/statuses`, which includes replies and boosts unless told otherwise). Every page
 * derives the account id from the current Fedizen grant and checks it against the linked handle. Only the provider
 * cursor comes back from the client.
 */
export const getMyActivity = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => me.extend({ max: z.string().min(1).max(512).optional() }).strict().parse(d))
  .handler(async ({ data, context }): Promise<{ posts: FedizenPost[]; next?: string; error?: Problem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const [{ tokenFor, fedizenGet, readVerifiedFedizenViewer, PAGE_CURSOR }, { fromStatuses }, { withArticleAuthors }] =
      await Promise.all([import('./fedizen.server'), import('./fedizen-feed'), import('./feed-enrich.server')]);
    const t = await tokenFor(context.userId);
    if (!t) return { posts: [], error: 'not-connected' };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead<{ posts: FedizenPost[]; next?: string; error?: Problem }>(context.userId, t, async () => {
      const cursor = data.max ? encodeURIComponent(data.max) : undefined;
      if (cursor && !PAGE_CURSOR.test(cursor)) return { posts: [], error: 'unavailable' };
      const viewer = await readVerifiedFedizenViewer(t.access_token).catch(() => null);
      const { matchesLinkedFedizenHandle } = await import('./bonfire-private.server');
      if (!viewer || !matchesLinkedFedizenHandle(t.account_handle, viewer.handle)) return { posts: [], error: 'unavailable' };
      const id = viewer.id;
      const r = await fedizenGet(t.access_token, `/api/v1/accounts/${encodeURIComponent(id)}/statuses?limit=20${cursor ? `&max_id=${cursor}` : ''}`, { freshProvider: true }).catch(() => null);
      if (!r || r.status !== 200) return { posts: [], error: r ? problem(r.status) : 'unavailable' };
      return { posts: await withArticleAuthors(fromStatuses(r.data as never), 800, t.access_token), ...(r.next ? { next: r.next } : {}) };
    });
    return authorized.ok ? authorized.value : { posts: [], error: 'unavailable' };
  });
