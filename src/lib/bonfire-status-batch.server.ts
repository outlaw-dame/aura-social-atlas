import { z } from 'zod';
import { BonfireGraphQLError, requestBonfireGraphQL, type BonfireGraphQLRequest } from './bonfire-graphql.server';
import { matchesLinkedFedizenHandle } from './bonfire-private.server';
import { fromStatuses, type FedizenPost } from './fedizen-feed';

/**
 * Several posts in one request, as the reader sees them.
 *
 * Fedizen's Mastodon API has no way to read several posts at once (Mastodon's `GET /api/v1/statuses?id[]=` is 4.3;
 * Bonfire has only `/statuses/:id`), and each such read is one of Atlas's 54 a minute (fedizen-instance-budget.ts).
 * Bonfire builds that answer from its GraphQL `status(id:)` field (bonfire_social SocialMastoAdapter.read_status,
 * the same selection as here), and one GraphQL request may ask for it many times by alias. So a page's worth of
 * posts costs one request, counted against GraphQL's own minute instead.
 *
 * Checked on Fedizen (Bonfire 1.1.0, 30 Nov 2026, signed out, public posts only): 12 aliases in one request pass
 * validation and the complexity limit; `status(id)` answers the post's create activity with `id` = `objectId` = the
 * status id; a post that isn't there is `null` at its alias with a `not_found` error. Not checked with a signed-in
 * reader from here: used only where owner GraphQL reads are accepted (ATLAS_BONFIRE_NATIVE_GRAPHQL_READS=verified),
 * and `me` is asked in the same request and must be the linked account, or nothing is used.
 *
 * What GraphQL carries: author, text, title, content warning (Bonfire marks a post sensitive exactly when it has
 * one: Mappers.Status), media with descriptions, counts, the reader's like/boost/bookmark, and what it replies to.
 * What only the Mastodon API adds (from batch loaders outside GraphQL): link preview card, poll, mentions, hashtags,
 * custom emoji, language and audience. A post read this way therefore has no `visibility`, and is treated as private
 * wherever that matters (cloud translation is not offered for it; on-device translation is). So this is for places that show a post compactly (the post a reply answers);
 * a full card still reads the Mastodon API.
 */
export const STATUS_BATCH_MAX = 12;
const STATUS_ID = /^[A-Za-z0-9_-]{1,64}$/;

const ACTOR = 'id character{username canonicalUri} profile{name icon}';
const STATUS_SELECTION = `id objectId date canonicalUri verb{verb} boostCount likeCount repliesCount
  likedByMe boostedByMe bookmarkedByMe
  objectPostContent{name summary htmlBody}
  subject{__typename ... on User{${ACTOR}} ... on Category{${ACTOR}}}
  media{url mediaType thumbnailUrl description}
  replied{replyToId}
  object{__typename ... on Post{id}}`;

/** The document for `n` posts: fixed text, ids only ever as variables. */
export function statusBatchDocument(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > STATUS_BATCH_MAX) throw new Error('Unsupported status batch size.');
  const idx = Array.from({ length: n }, (_, i) => i);
  return `query AtlasStatusBatch(${idx.map(i => `$id${i}:ID!`).join(',')}) {
  me { user { character { username } } }
  ${idx.map(i => `s${i}: status(id:$id${i}) { ${STATUS_SELECTION} }`).join('\n  ')}
}`;
}

const text = (max: number) => z.string().max(max).nullish();
const actorSchema = z.object({
  __typename: text(40),
  id: text(64),
  character: z.object({ username: text(320), canonicalUri: text(2048) }).nullish(),
  profile: z.object({ name: text(500), icon: text(2048) }).nullish(),
}).nullish();
const nodeSchema = z.object({
  id: z.string().min(1).max(64),
  objectId: text(64),
  date: text(64),
  canonicalUri: text(2048),
  verb: z.object({ verb: text(40) }).nullish(),
  boostCount: z.number().int().nonnegative().nullish(),
  likeCount: z.number().int().nonnegative().nullish(),
  repliesCount: z.number().int().nonnegative().nullish(),
  likedByMe: z.boolean().nullish(),
  boostedByMe: z.boolean().nullish(),
  bookmarkedByMe: z.boolean().nullish(),
  objectPostContent: z.object({ name: text(1000), summary: text(5000), htmlBody: text(500_000) }).nullish(),
  subject: actorSchema,
  media: z.array(z.object({ url: text(2048), mediaType: text(120), thumbnailUrl: text(2048), description: text(5000) })).max(40).nullish(),
  replied: z.object({ replyToId: text(64) }).nullish(),
  object: z.object({ __typename: text(40), id: text(64) }).nullish(),
});
type Node = z.infer<typeof nodeSchema>;
const meSchema = z.object({ user: z.object({ character: z.object({ username: text(320) }).nullish() }).nullish() }).nullish();

const http = (u?: string | null) => (u && /^https:\/\//i.test(u) ? u : undefined);
const mediaKind = (type?: string | null) => (type?.startsWith('image/') ? (type === 'image/gif' ? 'gifv' : 'image') : type?.startsWith('video/') ? 'video' : type?.startsWith('audio/') ? 'audio' : 'unknown');

/**
 * The node as the Mastodon-shaped status Bonfire would build from it, with only what GraphQL carries, so it goes
 * through the same reader as every other post (fromStatuses: titles, long-form, content warnings, media).
 * Undefined when it isn't a plain post by its author under the id asked for.
 */
export function statusFromBatchNode(id: string, node: Node): Record<string, unknown> | undefined {
  if (node.id !== id || (node.objectId && node.objectId !== id) || node.object?.__typename !== 'Post' || (node.object.id && node.object.id !== id)) return undefined;
  if (node.verb?.verb && node.verb.verb !== 'Create') return undefined;
  const username = node.subject?.character?.username?.replace(/^@/, '');
  if (!username) return undefined;
  const local = !username.includes('@');
  const cw = node.objectPostContent?.summary?.trim();
  const actor = http(node.subject?.character?.canonicalUri);
  return {
    id,
    uri: http(node.canonicalUri),
    // Fedizen's own posts open on their Fedizen page; another server's on its own address.
    url: local || !http(node.canonicalUri) ? `https://fedizen.net/post/${encodeURIComponent(id)}` : http(node.canonicalUri),
    created_at: node.date ?? undefined,
    content: node.objectPostContent?.htmlBody ?? '',
    name: node.objectPostContent?.name ?? null,
    spoiler_text: cw || '',
    // Bonfire has no separate flag: a content warning marks the post sensitive (Mappers.Status).
    sensitive: !!cw,
    account: { id: node.subject?.id ?? undefined, acct: username, username: username.split('@')[0], display_name: node.subject?.profile?.name ?? '', avatar: http(node.subject?.profile?.icon), url: actor, uri: actor },
    media_attachments: (node.media ?? []).flatMap(m => (http(m.url) ? [{ type: mediaKind(m.mediaType), url: http(m.url), preview_url: http(m.thumbnailUrl) ?? (m.mediaType?.startsWith('image/') ? http(m.url) : undefined), description: m.description ?? null }] : [])),
    replies_count: node.repliesCount ?? 0, reblogs_count: node.boostCount ?? 0, favourites_count: node.likeCount ?? 0,
    favourited: node.likedByMe === true, reblogged: node.boostedByMe === true, bookmarked: node.bookmarkedByMe === true,
    in_reply_to_id: node.replied?.replyToId && STATUS_ID.test(node.replied.replyToId) ? node.replied.replyToId : null,
  };
}

type Seams = Pick<BonfireGraphQLRequest<unknown>, 'fetchImpl' | 'waitImpl' | 'signal'>;


/**
 * Reads up to STATUS_BATCH_MAX posts in one GraphQL request as the account `linkedHandle`. The map holds the posts
 * Fedizen showed this reader; an id it didn't show (gone, or not theirs to see) is simply absent, as with the
 * Mastodon API's 404; one it showed that isn't a plain post (a poll, a boost) is there as `null`, for the caller to
 * read from the Mastodon API. Null when nothing can be said (the request failed, or `me` isn't the linked account):
 * the caller decides whether to read another way.
 */
export async function readStatusBatch(accessToken: string, linkedHandle: string | null, ids: string[], seams: Seams = {}): Promise<Map<string, FedizenPost | null> | null> {
  const wanted = [...new Set(ids)].filter(id => STATUS_ID.test(id)).slice(0, STATUS_BATCH_MAX);
  if (!wanted.length) return new Map();
  if (!linkedHandle) return null;
  try {
    const answer = await requestBonfireGraphQL({
      ...seams,
      document: statusBatchDocument(wanted.length),
      operation: 'query',
      variables: Object.fromEntries(wanted.map((id, i) => [`id${i}`, id])),
      accessToken,
      tolerateNotFound: true,
      validate: data => {
        const d = z.record(z.string(), z.unknown()).parse(data);
        return { me: meSchema.parse(d.me), nodes: wanted.map((_, i) => (d[`s${i}`] == null ? null : nodeSchema.parse(d[`s${i}`]))) };
      },
    });
    // The answer is used only when it is this account's own view: the same check as every owner GraphQL read.
    if (!matchesLinkedFedizenHandle(linkedHandle, answer.me?.user?.character?.username)) return null;
    const found = new Map<string, FedizenPost | null>();
    wanted.forEach((id, i) => {
      const node = answer.nodes[i];
      if (!node) return;
      const status = statusFromBatchNode(id, node);
      // No audience is claimed: GraphQL doesn't say who may see a post, and nothing else read here proves it now
      // (a guest having read it earlier doesn't). A post without one is treated as private; a cloud translation asks
      // Fedizen for its audience at that moment, as the reader (translation/plan.ts audienceUnknown).
      found.set(id, (status ? fromStatuses([status] as never)[0] : undefined) ?? null);
    });
    return found;
  } catch (e) {
    if (e instanceof BonfireGraphQLError || e instanceof z.ZodError) return null;
    throw e;
  }
}
