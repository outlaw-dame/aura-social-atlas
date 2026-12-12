import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireSupabaseAuth } from '@/integrations/supabase/auth-middleware';
import { assertFedizenSessionIntent } from './fedizen-feed';
import type { NativeBonfireIdentity, NativeBonfireNotice } from './bonfire-private.server';
import type { FedizenPost } from './fedizen-feed';

export function nativeBonfireReadEnabled(value: string | undefined): boolean {
  return value === 'verified';
}

export type NativeBonfireSnapshot = {
  status: 'disabled' | 'disconnected' | 'authorization-required' | 'identity-unverified' | 'unavailable' | 'available';
  identity: NativeBonfireIdentity;
  /** Native IDs and account fields are not assumed to equal REST or OIDC IDs. */
  restAccountHandle: string | null;
  /** Home posts as the REST feed shows them (hydrateNativeBonfireHome); GraphQL-only cards where a read failed. */
  posts: FedizenPost[];
  notices: NativeBonfireNotice[];
  homeEndCursor: string | null;
  homeHasNextPage: boolean;
  notificationEndCursor: string | null;
  notificationHasNextPage: boolean;
};

/** Native Home's allowance for reading its posts' details on the first load (hydrateNativeBonfireHome's default). */
const HYDRATION_MS = 2500;
/** At most this long for the REST Home read that answers most of the newest page at once. */
const HOME_PREFETCH_MS = 1500;
/** What single-post reads always get, however long the REST Home read took. */
const HYDRATION_MIN_MS = 1000;

/** Native Home posts with REST details and the same enrichment as the REST feeds; server only. */
async function hydratedHome(
  native: typeof import('./bonfire-private.server'),
  page: Parameters<typeof import('./bonfire-private.server').hydrateNativeBonfireHome>[0],
  accessToken: string,
  accountHandle: string | null | undefined,
  first = false,
): Promise<FedizenPost[]> {
  const [{ fedizenGet }, { fromStatuses }, { withArticleAuthors }, { readStatusBatch, STATUS_BATCH_MAX }] = await Promise.all([
    import('./fedizen.server'), import('./fedizen-feed'), import('./feed-enrich.server'), import('./bonfire-status-batch.server'),
  ]);
  // The newest page: Fedizen's REST Home answers most of its posts in ONE request, each with everything a card needs,
  // its audience included (Bonfire batch-loads every status's boundaries for a timeline page:
  // SocialMastoAdapter batch_load_supplementary → BatchLoaders visibility_by_object), where reading them one by one
  // spends a request per post of the instance's minute. Posts it doesn't have are read one by one, as before.
  // It shares the page's 2.5 s hydration allowance: a slow REST Home never holds the first page (the GraphQL cards are
  // already there); past HOME_PREFETCH_MS it is ignored and posts are read one by one in what's left.
  const started = Date.now();
  let fromHome = new Map<string, FedizenPost>();
  if (first) {
    const r = await Promise.race([
      fedizenGet(accessToken, '/api/v1/timelines/home?limit=40', { freshProvider: true }).catch(() => null),
      new Promise<null>(done => setTimeout(() => done(null), HOME_PREFETCH_MS)),
    ]);
    if (r?.status === 200) fromHome = native.restHomeByStatus(fromStatuses(r.data as never));
  }
  const budgetMs = Math.max(HYDRATION_MIN_MS, HYDRATION_MS - (Date.now() - started));
  const posts = await native.hydrateNativeBonfireHome(page, async statusId => {
    const r = await fedizenGet(accessToken, `/api/v1/statuses/${statusId}`, { freshProvider: true }).catch(() => null);
    if (r?.status === 429) return native.NATIVE_STATUS_THROTTLED;
    if (r && (r.status === 401 || r.status === 403 || r.status === 404)) return native.NATIVE_STATUS_DENIED;
    return r?.status === 200 ? fromStatuses(r.data as never)[0] : undefined;
  }, budgetMs, undefined, async missing => {
    const out = new Map<string, FedizenPost | null>();
    for (let i = 0; i < missing.length && i < 3 * STATUS_BATCH_MAX; i += STATUS_BATCH_MAX) {
      const ids = missing.slice(i, i + STATUS_BATCH_MAX);
      const got = await readStatusBatch(accessToken, accountHandle ?? null, ids);
      if (!got) break; // transient or inconclusive whole-batch failure
      for (const id of ids) {
        // Successful batch: missing alias is a conclusive absence.
        // A present null is an unsupported card shape, not a denial.
        if (!got.has(id)) out.set(id, null);
        else { const post = got.get(id); if (post) out.set(id, post); }
      }
    }
    return out;
  }, fromHome);
  return withArticleAuthors(posts, 2000, accessToken);
}

/**
 * Operator gated until a real, consented OAuth test proves that Fedizen's
 * delegated API bearer is accepted by GraphQL and resolves the correct user.
 * This must not silently replace the currently working REST Home experience.
 */
export const getNativeBonfireSnapshot = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .inputValidator(input => z.object({
    expectedAtlasUserId: z.string().uuid(),
    homeAfter: z.string().max(2048).nullable().optional(),
    notificationsAfter: z.string().max(2048).nullable().optional(),
  }).parse(input))
  .handler(async ({ data, context }): Promise<NativeBonfireSnapshot> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const base = {
      identity: null,
      restAccountHandle: null,
      posts: [],
      notices: [],
      homeEndCursor: null,
      homeHasNextPage: false,
      notificationEndCursor: null,
      notificationHasNextPage: false,
    } satisfies Omit<NativeBonfireSnapshot, 'status'>;

    if (!nativeBonfireReadEnabled(process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'])) {
      return { ...base, status: 'disabled' };
    }

    try {
      const [{ verifiedNativeBonfireConnection }, native] = await Promise.all([
        import('./bonfire-verified-connection.server'),
        import('./bonfire-private.server'),
      ]);
      const connection = await verifiedNativeBonfireConnection(data.expectedAtlasUserId, context.userId);
      if (connection.status !== 'available') return { ...base, status: connection.status };
      const [home, notifications] = await Promise.all([
        connection.read(() => native.readNativeBonfirePage(connection.accessToken, 'myFeed', data.homeAfter ?? null)),
        connection.read(() => native.readNativeBonfirePage(connection.accessToken, 'notifications', data.notificationsAfter ?? null)),
      ]);
      if (!home || !notifications) return { ...base, status: 'authorization-required' };
      if (home.viewerAccountId !== connection.identity?.accountId) {
        return { ...base, status: 'identity-unverified' };
      }
      const normalizedNotifications = native.normalizeNativeBonfireNotifications(notifications);
      const posts = await connection.read(() => hydratedHome(native, home, connection.accessToken, connection.accountHandle, !data.homeAfter));
      if (!(await connection.ownerBatch.mayPublish()))
        return { ...base, status: 'authorization-required' };
      return {
        status: 'available',
        identity: connection.identity,
        restAccountHandle: connection.accountHandle,
        posts,
        notices: normalizedNotifications.notices,
        homeEndCursor: home.pageInfo.endCursor ?? null,
        homeHasNextPage: home.pageInfo.hasNextPage,
        notificationEndCursor: normalizedNotifications.pageInfo.endCursor ?? null,
        notificationHasNextPage: normalizedNotifications.pageInfo.hasNextPage,
      };
    } catch {
      // No raw GraphQL, token, or private account data in errors/logs.
      return { ...base, status: 'unavailable' };
    }
  });

/**
 * Cursor continuation fetches only Home, never re-fetching notifications.
 * Authentication, linked-account verification and the release gate are
 * independently enforced on *every* page—not inherited from browser state.
 */
export const getNativeBonfireHomeContinuation = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .inputValidator(input => z.object({
    expectedAtlasUserId: z.string().uuid(),
    after: z.string().min(1).max(2048).regex(/^[^\u0000-\u001f\u007f]+$/),
  }).parse(input))
  .handler(async ({ data, context }): Promise<NativeBonfireSnapshot> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const base = {
      identity: null,
      restAccountHandle: null,
      posts: [],
      notices: [],
      homeEndCursor: null,
      homeHasNextPage: false,
      notificationEndCursor: null,
      notificationHasNextPage: false,
    } satisfies Omit<NativeBonfireSnapshot, 'status'>;
    if (!nativeBonfireReadEnabled(process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'])) {
      return { ...base, status: 'disabled' };
    }
    try {
      const [{ verifiedNativeBonfireConnection }, native] = await Promise.all([
        import('./bonfire-verified-connection.server'),
        import('./bonfire-private.server'),
      ]);
      const connection = await verifiedNativeBonfireConnection(data.expectedAtlasUserId, context.userId);
      if (connection.status !== 'available') return { ...base, status: connection.status };

      const home = await connection.read(() => native.readNativeBonfirePage(connection.accessToken, 'myFeed', data.after));
      if (!home) return { ...base, status: 'authorization-required' };
      if (home.viewerAccountId !== connection.identity?.accountId) {
        return { ...base, status: 'identity-unverified' };
      }
      // Repeating the incoming cursor with a claimed next page would leave
      // a client in a non-advancing pagination loop. Reject such a response.
      if (home.pageInfo.hasNextPage &&
        (!home.pageInfo.endCursor || home.pageInfo.endCursor === data.after)) {
        return { ...base, status: 'unavailable' };
      }
      const posts = await connection.read(() => hydratedHome(native, home, connection.accessToken, connection.accountHandle));
      if (!(await connection.ownerBatch.mayPublish()))
        return { ...base, status: 'authorization-required' };
      return {
        ...base,
        status: 'available',
        identity: connection.identity,
        restAccountHandle: connection.accountHandle,
        posts,
        homeEndCursor: home.pageInfo.endCursor ?? null,
        homeHasNextPage: home.pageInfo.hasNextPage,
      };
    } catch {
      return { ...base, status: 'unavailable' };
    }
  });

const STATUS_IDS = z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).min(1).max(20);

/**
 * Details for native Home cards that weren't read in time on the first load (their statusRef): read with a longer
 * allowance, after the page is already on screen, and enriched as every feed is. Same gate, session and identity
 * checks as the snapshot; the reader's own connection decides what Fedizen will show.
 */
export const getNativeHomeDetails = createServerFn({ method: 'POST' })
  .middleware([requireSupabaseAuth])
  .inputValidator(input => z.object({ expectedAtlasUserId: z.string().uuid(), statusIds: STATUS_IDS }).strict().parse(input))
  .handler(async ({ data, context }): Promise<{ status: NativeBonfireSnapshot['status']; posts: Record<string, FedizenPost>; deniedStatusIds?: string[] }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    if (!nativeBonfireReadEnabled(process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'])) return { status: 'disabled', posts: {} };
    try {
      const [{ verifiedNativeBonfireConnection }, native, { fedizenGet }, { fromStatuses }, { withArticleAuthors }] = await Promise.all([
        import('./bonfire-verified-connection.server'), import('./bonfire-private.server'), import('./fedizen.server'),
        import('./fedizen-feed'), import('./feed-enrich.server'),
      ]);
      const connection = await verifiedNativeBonfireConnection(data.expectedAtlasUserId, context.userId);
      if (connection.status !== 'available') return { status: connection.status, posts: {} };
      const denied = new Set<string>();
      const found = await connection.read(() => native.readStatuses(data.statusIds, async id => {
        const r = await fedizenGet(connection.accessToken, `/api/v1/statuses/${id}`, { freshProvider: true }).catch(() => null);
        if (r?.status === 429) return native.NATIVE_STATUS_THROTTLED;
        if (r && (r.status === 401 || r.status === 403 || r.status === 404)) denied.add(id);
        return r?.status === 200 ? fromStatuses(r.data as never)[0] : undefined;
      }, 8000));
      const ids = [...found.keys()];
      const enriched = await connection.read(() => withArticleAuthors(ids.map(id => found.get(id)!), 2000, connection.accessToken));
      if (!(await connection.ownerBatch.mayPublish()))
        return { status: 'authorization-required', posts: {} };
      return { status: 'available', posts: Object.fromEntries(ids.map((id, i) => [id, enriched[i]])), deniedStatusIds: [...denied] };
    } catch {
      return { status: 'unavailable', posts: {} };
    }
  });

/**
 * The newest native Home page as GraphQL-only cards, to tell which posts are new (the new-posts pill) without reading
 * each one: those are read when the reader asks to see them.
 */
export const getNativeBonfireHomeLatest = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .inputValidator(input => z.object({ expectedAtlasUserId: z.string().uuid() }).strict().parse(input))
  .handler(async ({ data, context }): Promise<{ status: NativeBonfireSnapshot['status']; posts: FedizenPost[] }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    if (!nativeBonfireReadEnabled(process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'])) return { status: 'disabled', posts: [] };
    try {
      const [{ verifiedNativeBonfireConnection }, native] = await Promise.all([
        import('./bonfire-verified-connection.server'), import('./bonfire-private.server'),
      ]);
      const connection = await verifiedNativeBonfireConnection(data.expectedAtlasUserId, context.userId);
      if (connection.status !== 'available') return { status: connection.status, posts: [] };
      const home = await connection.read(() => native.readNativeBonfirePage(connection.accessToken, 'myFeed', null));
      if (!home) return { status: 'authorization-required', posts: [] };
      if (home.viewerAccountId !== connection.identity?.accountId) {
        return { status: 'identity-unverified', posts: [] };
      }
      if (!(await connection.ownerBatch.mayPublish()))
        return { status: 'authorization-required', posts: [] };
      return { status: 'available', posts: native.nativeLatestPreview(home) };
    } catch {
      return { status: 'unavailable', posts: [] };
    }
  });
