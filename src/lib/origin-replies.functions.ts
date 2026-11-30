import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireSupabaseAuth } from '@/integrations/supabase/auth-middleware';
import { assertFedizenSessionIntent } from './fedizen-feed';
import { authorsToCheck, originOf, originReplies, visibleOriginReplies, withFedizenIds, type AuthorCheck, type OriginReply } from './origin-replies';
import { OriginInflight } from './origin-inflight';

/**
 * A remote post's replies as its own server has them (GET /api/v1/statuses/:id/context there, public posts only), for
 * the conversation view to add the ones Fedizen lacks (origin-replies.ts), with the reader's blocks and mutes applied
 * (visibleOriginReplies): Fedizen never saw these replies, so its own filtering didn't either.
 *
 * The origin read is public data, through safeFetch (public https only, every hop's addresses checked, redirects
 * re-validated, 3.5 s, 512 KB). Identical simultaneous origin reads share
 * one bounded request, but completed post bodies are NEVER retained:
 * an external delete/audience change has no revocation notification.
 * The reader's moderation is read with their own Fedizen grant on the server, never cached across people, and when it can't be read
 * completely no origin replies are shown. Empty when the server doesn't answer this way.
 */
const LOOKUPS_AT_ONCE = 8;
// At most 24 distinct remote contexts can be in flight in this process.
// Over-capacity and transport failures return zero bodies, without retries.
const originInflight = new OriginInflight<OriginReply[]>(24);

async function readOrigin(host: string, id: string): Promise<OriginReply[]> {
  const response = await originInflight.run(`${host}/${id}`, async () => {
    const { safeFetch } = await import('./article-author.server');
    const res = await safeFetch(`https://${host}/api/v1/statuses/${id}/context`, 'application/json').catch(() => null);
    try {
      const body = res ? JSON.parse(res.text) as { descendants?: unknown } : null;
      return originReplies(body?.descendants, host);
    } catch { return []; /* not this API */ }
  }).catch(() => undefined);
  // No completed reply body survives in a process-wide cache. Each new
  // request must consult the current remote-origin public endpoint.
  return response ?? [];
}

export const getOriginReplies = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => {
    const { url, expectedAtlasUserId } = z.object({ url: z.string().max(2048), expectedAtlasUserId: z.string().uuid() }).strict().parse(d);
    const origin = originOf(url);
    if (!origin) throw new Error('Not a post address Atlas can read replies for.');
    return { ...origin, expectedAtlasUserId };
  })
  .handler(async ({ data, context }): Promise<{ replies: OriginReply[] }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    const t = await tokenFor(context.userId);
    if (!t) return { replies: [] };
    const replies = await readOrigin(data.host, data.id);
    if (!replies.length) return { replies: [] };

    const [{ readSpotlightModeration }, { readOwnerNativeModeration, mergeVerifiedOwnerModeration }, { inPool }, { blockedServersOf, withAtlasServers }, mc] = await Promise.all([
      import('./spotlight-moderation.server'), import('./spotlight-native-moderation.server'), import('./in-pool'), import('./server-blocks.server'), import('./moderation-cache.server'),
    ]);
    const uid = await mc.moderationScope(context.userId, t.access_token);
    const authors = authorsToCheck(replies);
    const [rest, native, looked, atlasServers] = await Promise.all([
      // Kept briefly per person (moderation-cache.server.ts), so each conversation doesn't read the lists again.
      mc.cachedModeration(uid, () => readSpotlightModeration(path => fedizenGet(t.access_token, path, { requireCompleteModeration: true }))),
      readOwnerNativeModeration(t.access_token, t.account_handle ?? ''),
      // Each author as Fedizen knows them: its id there, or not known to it (404), or no answer. Looked up once a while.
      inPool(authors, LOOKUPS_AT_ONCE, async acct => {
        const kept = mc.knownAuthor(uid, acct);
        if (kept) return { acct, ...kept, fromCache: true };
        const r = await fedizenGet(t.access_token, `/api/v1/accounts/lookup?acct=${encodeURIComponent(acct)}`).catch(() => null);
        const id = r?.status === 200 ? (r.data[0] as { id?: unknown } | undefined)?.id : undefined;
        const found = { id: typeof id === 'string' ? id : undefined, unknown: r?.status === 404 };
        // Do not cache before the strict moderation snapshot is known current.
        // A block/mute can invalidate the scope while this lookup awaits Fedizen.
        return { acct, ...found, fromCache: false };
      }).catch(() => null),
      // The servers they block in Atlas (Fedizen gives apps no list of the ones blocked there).
      blockedServersOf(context.userId),
    ]);
    if (!mc.isCurrentModeration(uid, rest)) return { replies: [] };
    const moderation = withAtlasServers(mergeVerifiedOwnerModeration(rest, native), atlasServers);
    if (!moderation || !looked) return { replies: [] };
    // All awaited lookups completed and the user's snapshot is still current.
    // Cache only new lookups; don't renew unrelated entries' TTL on every view.
    for (const l of looked) if (!l.fromCache) {
      mc.keepAuthor(uid, l.acct, { id: l.id, unknown: l.unknown });
    }

    const known = looked.filter((l): l is typeof l & { id: string } => !!l.id);
    const relations = new Map<string, { blocking?: boolean | null; muting?: boolean | null; domain_blocking?: boolean | null }>();
    for (const l of known) { const kept = mc.knownRelation(uid, l.id); if (kept) relations.set(l.id, kept); }
    const ask = known.filter(l => !relations.has(l.id));
    if (ask.length) {
      const q = ask.map(l => `id%5B%5D=${encodeURIComponent(l.id)}`).join('&');
      const r = await fedizenGet(t.access_token, `/api/v1/accounts/relationships?${q}`).catch(() => null);
      if (r?.status !== 200 || !mc.isCurrentModeration(uid, rest)) return { replies: [] };
      for (const rel of r.data as { id: string; blocking?: boolean | null; muting?: boolean | null; domain_blocking?: boolean | null }[]) {
        relations.set(rel.id, rel);
        mc.keepRelation(uid, rel.id, rel);
      }
    }
    const checks = new Map<string, AuthorCheck>(looked.map(l => {
      if (l.id) {
        const rel = relations.get(l.id);
        return [l.acct, rel ? { state: 'known', ...rel } : { state: 'unreadable' }];
      }
      return [l.acct, l.unknown ? { state: 'unknown' } : { state: 'unreadable' }];
    }));
    const ids = new Map(known.map(l => [l.acct, l.id] as const));
    // Author lookups and relationship checks may complete after the person
    // blocks/mutes or disconnects Fedizen. Do not return a pre-change result.
    if (!mc.isCurrentModeration(uid, rest)) return { replies: [] };
    return { replies: withFedizenIds(visibleOriginReplies(replies, moderation, checks), ids) };
  });
