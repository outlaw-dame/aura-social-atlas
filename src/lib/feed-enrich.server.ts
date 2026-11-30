import { creditsBesidesAuthor, fromStatuses, type FedizenNotice, type FedizenPost } from './fedizen-feed';

/*
 * What every personal feed adds to Fedizen's posts before Atlas shows them: verified "More from" credits and players
 * for linked articles, real avatars where Fedizen gave its placeholder, and the post each reply answers. Server only;
 * shared by the REST feeds (fedizen.functions.ts) and native Bonfire Home (bonfire-private.functions.ts).
 */

/**
 * "More from" for links in posts, as Mastodon shows under a link preview, but verified the Atlas way: the article's
 * own ActivityPub record (attributedTo) first, then its fediverse:creator tag; an author counts only if their
 * account is on the article's host or lists its domain (attributionDomains). Shares the Spotlight resolver's cache
 * and time budget, so a slow publisher never holds up the feed: what isn't ready shows on the next load.
 */
export async function withArticleAuthors(posts: FedizenPost[], budgetMs = 2000, token?: string): Promise<FedizenPost[]> {
  // Credits, faces and reply parents at the same time, not one after the other: each has its own budget, so a page
  // waits at most the longest of them (2 s on a first page), not their sum (2 s + 1.5 s), when caches are cold.
  const [enriched, parents] = await Promise.all([
    withArticleAuthorsAndFaces(posts, budgetMs),
    token ? replyParents(posts, token, Math.min(budgetMs, 1500)) : Promise.resolve(null),
  ]);
  return parents ? withParents(enriched, parents) : enriched;
}

/**
 * The post each reply answers, shown above it in feeds as Ivory and Phanpy do (Bonfire's own feed shows only "reply
 * in thread"). Read from Fedizen with the reader's own connection, so Fedizen's boundaries and blocks decide: a parent
 * it won't show (a blocked author or instance, a post the reader may not see) is simply left out. A parent already on
 * the page is reused. At most 12 per page, in parallel, within a time budget.
 */
async function replyParents(posts: FedizenPost[], token: string, budgetMs: number): Promise<Map<string, FedizenPost>> {
  const onPage = new Set(posts.map(p => p.statusId ?? p.id));
  const wanted = [...new Set(posts.flatMap(p => (p.replyTo && !onPage.has(p.replyTo.statusId) ? [p.replyTo.statusId] : [])))].slice(0, 12);
  const found = new Map<string, FedizenPost>();
  if (wanted.length) {
    const work = (async () => {
      // All of them in one GraphQL request where owner GraphQL reads are accepted (bonfire-status-batch.server.ts):
      // one request instead of up to 12 of the 54 a minute Atlas has for everyone (fedizen-instance-budget.ts).
      const batched = await parentsInOneRequest(token, wanted);
      // Read one by one: everything when there was no batch, else only what it showed but couldn't carry (a poll).
      const singly = batched ? wanted.filter(id => batched.get(id) === null) : wanted;
      if (batched) for (const [id, post] of batched) if (post) found.set(id, post);
      if (!singly.length) return;
      const { fedizenGet } = await import('./fedizen.server');
      await Promise.all(singly.map(async id => {
        const r = await fedizenGet(token, `/api/v1/statuses/${id}`).catch(() => null);
        const parent = r?.status === 200 ? fromStatuses(r.data as never)[0] : undefined;
        if (parent) found.set(id, parent);
      }));
    })();
    await Promise.race([work, new Promise(res => setTimeout(res, budgetMs))]);
  }
  return found;
}

/** How long the one-request read stays off after it fails, so a Fedizen that refuses it doesn't cost a request per page. */
const BATCH_REST_MS = 10 * 60_000;
/** Test seam: what the one-request read uses. */
export const parentBatch = {
  offUntil: 0,
  enabled: () => typeof process !== 'undefined' && process.env?.['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'] === 'verified',
  read: async (token: string, ids: string[]): Promise<Map<string, FedizenPost | null> | null> => {
    const [{ readStatusBatch }, { linkedHandleOf }] = await Promise.all([import('./bonfire-status-batch.server'), import('./fedizen.server')]);
    return readStatusBatch(token, linkedHandleOf(token), ids);
  },
};
/** The parents from one GraphQL request, or null to read them one by one (off, failed, or not this account's view). */
async function parentsInOneRequest(token: string, ids: string[]): Promise<Map<string, FedizenPost | null> | null> {
  if (!parentBatch.enabled() || Date.now() < parentBatch.offUntil) return null;
  const answer = await parentBatch.read(token, ids).catch(() => null);
  if (!answer) {
    parentBatch.offUntil = Date.now() + BATCH_REST_MS;
    console.warn('Fedizen status batch not used; reading posts one by one', { minutes: BATCH_REST_MS / 60_000 });
  }
  return answer;
}

/** Each reply with the post it answers: read from Fedizen (replyParents) or already on the page. */
function withParents(posts: FedizenPost[], found: Map<string, FedizenPost>): FedizenPost[] {
  const onPage = new Map(posts.map(p => [p.statusId ?? p.id, p]));
  return posts.map(p => {
    if (!p.replyTo) return p;
    const parent = found.get(p.replyTo.statusId) ?? onPage.get(p.replyTo.statusId);
    // One level: the parent's own parent isn't carried.
    return parent ? { ...p, replyTo: { statusId: p.replyTo.statusId, post: { ...parent, replyTo: undefined } } } : p;
  });
}

export async function withArticleAuthorsAndFaces(posts: FedizenPost[], budgetMs = 2000): Promise<FedizenPost[]> {
  // Authors' and boosters' real avatars where Fedizen gave its placeholder, alongside the article work.
  const [withAuthors, faces, originVideos] = await Promise.all([
    withArticleAuthorsOnly(posts, budgetMs),
    actorAvatars(posts.flatMap(p => [
      ...(!p.avatar && p.actor ? [p.actor] : []), ...(p.booster && !p.booster.avatar && p.booster.actor ? [p.booster.actor] : []),
    ]), Math.min(budgetMs, 1500)),
    // Bonfire sometimes projects PeerTube/Loops as text-only Mastodon
    // statuses. A bounded origin read of explicit PUBLIC video objects fixes
    // the missing player without a new GraphQL API, signing credentials or
    // waiting serially for actor avatars and article attribution.
    import('./origin-video.server').then(m => m.originVideosFor(posts, Math.min(budgetMs, 1250))).catch(() =>
      new Map<string, import('./origin-video.server').OriginVideo>()),
  ]);
  if (!faces.size && !originVideos.size) return withAuthors;
  return withAuthors.map(p => {
    const a = !p.avatar && p.actor ? faces.get(p.actor) : undefined;
    const b = p.booster && !p.booster.avatar && p.booster.actor ? faces.get(p.booster.actor) : undefined;
    // A cached PUBLIC URI is not an authorization bypass: each card still
    // needs the original actor named by that exact ActivityPub object.
    const candidate = !p.video && !p.article?.video && p.uri ? originVideos.get(p.uri) : undefined;
    const origin = candidate && p.actor && candidate.authors.includes(p.actor) ? candidate : undefined;
    // An AP origin may explicitly label its video sensitive even when the
    // intermediary omitted its media flags. Never downgrade sensitivity.
    return a || b || origin ? {
      ...p,
      ...(a ? { avatar: a } : {}),
      ...(b && p.booster ? { booster: { ...p.booster, avatar: b } } : {}),
      ...(origin ? { video: origin.video, ...(origin.sensitive ? { sensitive: true } : {}) } : {}),
    } : p;
  });
}

/** Notices' real avatars where Fedizen gave its placeholder. */
export async function withActorAvatars(notices: FedizenNotice[], budgetMs = 1200): Promise<FedizenNotice[]> {
  const faces = await actorAvatars(notices.flatMap(n => (!n.avatar && n.actor ? [n.actor] : [])), budgetMs);
  return faces.size ? notices.map(n => (!n.avatar && n.actor && faces.get(n.actor) ? { ...n, avatar: faces.get(n.actor) } : n)) : notices;
}

/**
 * The avatar an actor itself publishes (its `icon`), for accounts Fedizen shows with its placeholder picture. Read
 * through the guarded fetch (public hosts only, size and time limits, no cookies), cached per isolate, and bounded by
 * a time budget: one that isn't back in time shows its initial now and its picture on the next load.
 */
const avatarCache = new Map<string, { at: number; url: string | null }>();
const AVATAR_MISS_MS = 5 * 60_000; // An unreachable actor is not proof of a missing icon.
export async function actorAvatars(actors: string[], budgetMs: number): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const todo: string[] = [];
  for (const a of [...new Set(actors)].slice(0, 24)) {
    const hit = avatarCache.get(a);
    if (hit && Date.now() - hit.at < (hit.url ? 6 * 3600_000 : AVATAR_MISS_MS)) { if (hit.url) out.set(a, hit.url); } else todo.push(a);
  }
  if (!todo.length) return out;
  // Kept in Supabase from before the server last slept (lookup-cache.server.ts)?
  const { readLookups, writeLookup } = await import('./lookup-cache.server');
  const kept = await readLookups<{ url: string | null }>('avatar', todo);
  for (const [a, v] of kept) {
    const url = typeof v?.url === 'string' ? v.url : null;
    avatarCache.set(a, { at: Date.now(), url });
    if (url) out.set(a, url);
  }
  const unknown = todo.filter(a => !kept.has(a));
  if (!unknown.length) return out;
  const { fetchActor } = await import('./article-author.server');
  const { activityPubImageUrl } = await import('./article-author');
  const work = Promise.all(unknown.map(async a => {
    const actor = await fetchActor(a).catch(() => null);
    const url = actor ? activityPubImageUrl(actor.icon) ?? null : null;
    if (avatarCache.size >= 1000) avatarCache.delete(avatarCache.keys().next().value as string);
    avatarCache.set(a, { at: Date.now(), url });
    writeLookup('avatar', a, { url }, url ? 6 * 3600_000 : AVATAR_MISS_MS);
    if (url) out.set(a, url);
  }));
  await Promise.race([work, new Promise(r => setTimeout(r, budgetMs))]);
  return new Map(out);
}

async function withArticleAuthorsOnly(posts: FedizenPost[], budgetMs = 2000): Promise<FedizenPost[]> {
  // A long-form article with no link card is resolved on its own page, so a publication's writers are credited too.
  const page = (p: FedizenPost) => (p.longform && !p.article && p.url.startsWith('https://') ? p.url : undefined);
  const urls = posts.flatMap(p => [p.article?.url, page(p)]).filter((u): u is string => !!u);
  if (!urls.length) return posts;
  const { resolveAuthorsFor, mediaFor } = await import('./article-author.server');
  const hints = Object.fromEntries(posts.flatMap(p => (p.article?.authorUrl ? [[p.article.url, { authorUrl: p.article.authorUrl }]] : [])));
  const found = await resolveAuthorsFor(urls, budgetMs, undefined, undefined, hints).catch(() => new Map<string, never[]>());
  return posts.map(p => {
    const own = page(p);
    if (own) { const c = creditsBesidesAuthor(p, found.get(own) ?? []); return c.length ? { ...p, credits: c } : p; }
    if (!p.article) return p;
    const a = creditsBesidesAuthor(p, found.get(p.article.url) ?? []);
    const m = mediaFor(p.article.url);
    // A post that already carries the video as an attachment needn't show it twice.
    const video = p.video ? undefined : m?.video;
    // Fedizen made no card for this link: the page's own preview (read while resolving its authors) stands in.
    const preview: { title?: string; description?: string; image?: string; provider?: string } = !p.article.title && m?.preview ? {
      title: m.preview.title, ...(m.preview.description ? { description: m.preview.description } : {}),
      ...(m.preview.image ? { image: m.preview.image } : {}), ...(m.preview.provider ? { provider: m.preview.provider } : {}),
    } : {};
    return a.length || m?.episode || video || preview.title ? { ...p, article: { ...p.article, ...preview, ...(a.length ? { authors: a } : {}), ...(m?.episode ? { episode: m.episode } : {}), ...(video ? { video } : {}) } } : p;
  });
}
