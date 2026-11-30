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

/** Native Home posts with REST details and the same enrichment as the REST feeds; server only. */
async function hydratedHome(
  native: typeof import('./bonfire-private.server'),
  page: Parameters<typeof import('./bonfire-private.server').hydrateNativeBonfireHome>[0],
  accessToken: string,
): Promise<FedizenPost[]> {
  const [{ fedizenGet }, { fromStatuses }, { withArticleAuthors }] = await Promise.all([
    import('./fedizen.server'), import('./fedizen-feed'), import('./feed-enrich.server'),
  ]);
  const posts = await native.hydrateNativeBonfireHome(page, async statusId => {
    const r = await fedizenGet(accessToken, `/api/v1/statuses/${statusId}`).catch(() => null);
    return r?.status === 200 ? fromStatuses(r.data as never)[0] : undefined;
  });
  return withArticleAuthors(posts, 2000, accessToken);
}

/**
 * Native GraphQL and its REST hydration must be one owner-authorized batch,
 * not a series of private requests whose response outlives a grant revoked
 * by another Railway process. This helper is server-only and invoked only
 * after requireSupabaseAuth and assertFedizenSessionIntent.
 *
 * tokenFor is a bounded process-local convenience, NOT the durable witness.
 * With the verified Phase 10 flag, authorizedOwnerReadBatch checks the
 * canonical owner row before the first native Me query and again after
 * every awaited GraphQL/REST/enrichment step and local moderation epoch.
 */
type NativeAuthorizedBatch<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'disconnected' }
  | { kind: 'unavailable' };

async function nativeAuthorizedOwnerBatch<T>(
  ownerId: string,
  read: () => Promise<T>,
): Promise<NativeAuthorizedBatch<T>> {
  const [{ tokenFor }, { authorizedOwnerReadBatch }] = await Promise.all([
    import('./fedizen.server'), import('./durable-owner-grant.server'),
  ]);
  const grant = await tokenFor(ownerId);
  if (!grant) return { kind: 'disconnected' };
  const checked = await authorizedOwnerReadBatch(ownerId, grant.access_token, read);
  return checked.authorized
    ? { kind: 'ok', value: checked.value }
    : { kind: 'unavailable' };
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
      const batch = await nativeAuthorizedOwnerBatch(context.userId,
        async (): Promise<NativeBonfireSnapshot> => {
          const [{ verifiedNativeBonfireConnection }, native] = await Promise.all([
            import('./bonfire-verified-connection.server'),
            import('./bonfire-private.server'),
          ]);
          const connection = await verifiedNativeBonfireConnection(data.expectedAtlasUserId, context.userId);
          if (connection.status !== 'available') return { ...base, status: connection.status };
          const [home, notifications] = await Promise.all([
            native.readNativeBonfirePage(connection.accessToken, 'myFeed', data.homeAfter ?? null),
            native.readNativeBonfirePage(connection.accessToken, 'notifications', data.notificationsAfter ?? null),
          ]);
          if (!home || !notifications) return { ...base, status: 'authorization-required' };
          if (home.viewerAccountId !== connection.identity?.accountId) {
            return { ...base, status: 'identity-unverified' };
          }
          const normalizedNotifications = native.normalizeNativeBonfireNotifications(notifications);
          return {
            status: 'available',
            identity: connection.identity,
            restAccountHandle: connection.accountHandle,
            posts: await hydratedHome(native, home, connection.accessToken),
            notices: normalizedNotifications.notices,
            homeEndCursor: home.pageInfo.endCursor ?? null,
            homeHasNextPage: home.pageInfo.hasNextPage,
            notificationEndCursor: normalizedNotifications.pageInfo.endCursor ?? null,
            notificationHasNextPage: normalizedNotifications.pageInfo.hasNextPage,
          };
        });
      return batch.kind === 'ok' ? batch.value : { ...base, status: batch.kind === 'disconnected' ? 'disconnected' : 'unavailable' };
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
      const batch = await nativeAuthorizedOwnerBatch(context.userId,
        async (): Promise<NativeBonfireSnapshot> => {
          const [{ verifiedNativeBonfireConnection }, native] = await Promise.all([
            import('./bonfire-verified-connection.server'),
            import('./bonfire-private.server'),
          ]);
          const connection = await verifiedNativeBonfireConnection(data.expectedAtlasUserId, context.userId);
          if (connection.status !== 'available') return { ...base, status: connection.status };

          const home = await native.readNativeBonfirePage(connection.accessToken, 'myFeed', data.after);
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
          return {
            ...base,
            status: 'available',
            identity: connection.identity,
            restAccountHandle: connection.accountHandle,
            posts: await hydratedHome(native, home, connection.accessToken),
            homeEndCursor: home.pageInfo.endCursor ?? null,
            homeHasNextPage: home.pageInfo.hasNextPage,
          };
        });
      return batch.kind === 'ok' ? batch.value : { ...base, status: batch.kind === 'disconnected' ? 'disconnected' : 'unavailable' };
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
  .handler(async ({ data, context }): Promise<{ status: NativeBonfireSnapshot['status']; posts: Record<string, FedizenPost> }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    if (!nativeBonfireReadEnabled(process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'])) return { status: 'disabled', posts: {} };
    try {
      const batch = await nativeAuthorizedOwnerBatch(context.userId,
        async (): Promise<{ status: NativeBonfireSnapshot['status']; posts: Record<string, FedizenPost> }> => {
          const [{ verifiedNativeBonfireConnection }, native, { fedizenGet }, { fromStatuses }, { withArticleAuthors }] = await Promise.all([
            import('./bonfire-verified-connection.server'), import('./bonfire-private.server'), import('./fedizen.server'),
            import('./fedizen-feed'), import('./feed-enrich.server'),
          ]);
          const connection = await verifiedNativeBonfireConnection(data.expectedAtlasUserId, context.userId);
          if (connection.status !== 'available') return { status: connection.status, posts: {} };
          const found = await native.readStatuses(data.statusIds, async id => {
            const r = await fedizenGet(connection.accessToken, `/api/v1/statuses/${id}`).catch(() => null);
            return r?.status === 200 ? fromStatuses(r.data as never)[0] : undefined;
          }, 8000);
          const ids = [...found.keys()];
          const enriched = await withArticleAuthors(ids.map(id => found.get(id)!), 2000, connection.accessToken);
          return { status: 'available', posts: Object.fromEntries(ids.map((id, i) => [id, enriched[i]])) };
        });
      return batch.kind === 'ok' ? batch.value : { status: batch.kind === 'disconnected' ? 'disconnected' : 'unavailable', posts: {} };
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
      const batch = await nativeAuthorizedOwnerBatch(context.userId,
        async (): Promise<{ status: NativeBonfireSnapshot['status']; posts: FedizenPost[] }> => {
          const [{ verifiedNativeBonfireConnection }, native] = await Promise.all([
            import('./bonfire-verified-connection.server'), import('./bonfire-private.server'),
          ]);
          const connection = await verifiedNativeBonfireConnection(data.expectedAtlasUserId, context.userId);
          if (connection.status !== 'available') return { status: connection.status, posts: [] };
          const home = await native.readNativeBonfirePage(connection.accessToken, 'myFeed', null);
          if (!home) return { status: 'authorization-required', posts: [] };
          if (home.viewerAccountId !== connection.identity?.accountId) {
            return { status: 'identity-unverified', posts: [] };
          }
          return { status: 'available', posts: native.nativeLatestPreview(home) };
        });
      return batch.kind === 'ok' ? batch.value : { status: batch.kind === 'disconnected' ? 'disconnected' : 'unavailable', posts: [] };
    } catch {
      return { status: 'unavailable', posts: [] };
    }
  });
