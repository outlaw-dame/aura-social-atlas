import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { STATUS_BATCH_MAX, readStatusBatch, statusBatchDocument, statusFromBatchNode } from '../src/lib/bonfire-status-batch.server';
import { BonfireGraphQLError, requestBonfireGraphQL } from '../src/lib/bonfire-graphql.server';
import { FEDIZEN_INSTANCE_BUDGET, fedizenGraphqlBudget, fedizenInstanceBudget } from '../src/lib/fedizen-instance-budget';
import { resetRateLimitState } from '../src/lib/fedizen-rate-limit';
import { parentBatch, withArticleAuthors } from '../src/lib/feed-enrich.server';
import type { FedizenPost } from '../src/lib/fedizen-feed';

const me = (username = 'ann') => ({ user: { character: { username } } });
const node = (id: string, extra: object = {}) => ({
  id, objectId: id, date: '2026-11-30T10:00:00Z', canonicalUri: `https://fedizen.net/pub/objects/${id}`, verb: { verb: 'Create' },
  boostCount: 2, likeCount: 5, repliesCount: 1, likedByMe: true, boostedByMe: false, bookmarkedByMe: true,
  objectPostContent: { name: null, summary: null, htmlBody: '<p>Hello there</p>' },
  subject: { __typename: 'User', id: '01ACC', character: { username: 'ben', canonicalUri: 'https://fedizen.net/pub/actors/ben' }, profile: { name: 'Ben', icon: 'https://fedizen.net/ben.png' } },
  media: [], replied: { replyToId: null }, object: { __typename: 'Post', id }, ...extra,
});
const notFound = (alias: string) => ({ code: 'not_found', message: ' Not Found.', status: 404, path: [alias] });
/** A fetch standing in for Fedizen's GraphQL endpoint; records what was asked. */
const graphql = (answer: (vars: Record<string, string>) => unknown, guest: (vars: Record<string, string>) => unknown = () => ({ data: {} })) => {
  const asked: { query: string; variables: Record<string, string>; auth: string | null }[] = [];
  const guests: Record<string, string>[] = [];
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const auth = new Headers(init?.headers).get('authorization');
    // The signed-out "can anyone read these" check is answered apart, and kept out of `asked` (see `guests`).
    if (!auth) { guests.push(body.variables); return new Response(JSON.stringify(guest(body.variables)), { headers: { 'content-type': 'application/json' } }); }
    asked.push({ query: body.query, variables: body.variables, auth });
    return new Response(JSON.stringify(answer(body.variables)), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { asked, guests, fetchImpl };
};
/** What a helper's result passes on as request seams. */
const seams = (g: { fetchImpl: typeof fetch }) => ({ fetchImpl: g.fetchImpl });

beforeEach(() => resetRateLimitState());

describe('the document', () => {
  test('one alias per post, ids only as variables, and me in the same request', () => {
    const doc = statusBatchDocument(3);
    expect(doc).toContain('query AtlasStatusBatch($id0:ID!,$id1:ID!,$id2:ID!)');
    expect(doc).toContain('me { user { character { username } } }');
    for (const i of [0, 1, 2]) expect(doc).toContain(`s${i}: status(id:$id${i})`);
    expect(doc).not.toContain('s3:');
    for (const f of ['likedByMe', 'boostedByMe', 'bookmarkedByMe', 'repliesCount', 'objectPostContent{name summary htmlBody}', 'replied{replyToId}', '... on Category']) expect(doc).toContain(f);
  });
  test('no more than the batch size, and never none', () => {
    expect(() => statusBatchDocument(STATUS_BATCH_MAX)).not.toThrow();
    expect(() => statusBatchDocument(STATUS_BATCH_MAX + 1)).toThrow();
    expect(() => statusBatchDocument(0)).toThrow();
  });
});

describe('a page of posts in one request', () => {
  test('twelve posts cost one GraphQL request and none of the Mastodon API\'s minute', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `01POST${i}`);
    const g = graphql(vars => ({ data: { me: me(), ...Object.fromEntries(Object.keys(vars).map(k => [`s${k.slice(2)}`, node(vars[k]!)])) } }));
    const found = await readStatusBatch('token-a', '@ann@fedizen.net', ids, g);
    expect(g.asked).toHaveLength(1);
    expect(g.asked[0]!.auth).toBe('Bearer token-a');
    expect(Object.values(g.asked[0]!.variables)).toEqual(ids);
    // The ids are nowhere in the document itself.
    expect(g.asked[0]!.query).not.toContain('01POST');
    expect(found?.size).toBe(12);
    expect(g.guests).toHaveLength(0);
    expect(fedizenGraphqlBudget.snapshot().inWindow).toBe(1);
    expect(fedizenInstanceBudget.snapshot().inWindow).toBe(0);
  });

  test('each post reads as the Mastodon API would give it: author, text, counts, the reader\'s own state, what it answers', async () => {
    const g = graphql(() => ({ data: { me: me(), s0: node('01A', { replied: { replyToId: '01PARENT' }, media: [{ url: 'https://fedizen.net/m/1.jpg', mediaType: 'image/jpeg', thumbnailUrl: 'https://fedizen.net/m/1s.jpg', description: 'A cat' }] }) } }));
    const p = (await readStatusBatch('token-a', 'ann', ['01A'], g))!.get('01A')!;
    expect(p).toMatchObject({
      statusId: '01A', author: 'Ben', handle: '@ben', acct: 'ben@fedizen.net', paragraphs: ['Hello there'], url: 'https://fedizen.net/post/01A',
      counts: { replies: 1, boosts: 2, likes: 5 }, liked: true, bookmarked: true, replyTo: { statusId: '01PARENT' },
      image: 'https://fedizen.net/m/1s.jpg', alt: ['A cat'],
    });
    expect(p.boosted).toBeUndefined();
  });

  test('a content warning is kept as one, and marks the media sensitive as Bonfire does', () => {
    const s = statusFromBatchNode('01A', node('01A', { objectPostContent: { name: null, summary: 'Spoilers', htmlBody: '<p>x</p>' }, media: [{ url: 'https://fedizen.net/m/1.jpg', mediaType: 'image/jpeg' }] }) as never)!;
    expect(s.spoiler_text).toBe('Spoilers');
    expect(s.sensitive).toBe(true);
    expect(statusFromBatchNode('01A', node('01A') as never)!.sensitive).toBe(false);
  });

  test('someone on another server keeps their full handle and their post\'s own address', () => {
    const s = statusFromBatchNode('01A', node('01A', { canonicalUri: 'https://mastodon.social/users/cy/statuses/1', subject: { __typename: 'User', id: '01C', character: { username: 'cy@mastodon.social', canonicalUri: 'https://mastodon.social/users/cy' }, profile: { name: 'Cy' } } }) as never)!;
    expect((s.account as { acct: string }).acct).toBe('cy@mastodon.social');
    expect(s.url).toBe('https://mastodon.social/users/cy/statuses/1');
  });

  test('no batched post claims an audience, so none can leave the device, and nothing is asked signed out', async () => {
    const { canLeaveDevice } = await import('../src/lib/translation/plan');
    // A guest could read 01A (now or earlier): that is no proof of who may see it now, and is never asked.
    const g = graphql(vars => ({ data: { me: me(), s0: node(vars.id0!) } }), () => ({ data: { s0: { id: '01A', objectId: '01A' } } }));
    for (let i = 0; i < 2; i++) {
      const p = (await readStatusBatch('token-a', 'ann', ['01A'], seams(g)))!.get('01A')!;
      expect(p.visibility).toBeUndefined();
      expect(canLeaveDevice(p)).toBe(false);
    }
    expect(g.guests).toHaveLength(0);
    expect(readFileSync('src/lib/bonfire-status-batch.server.ts', 'utf8')).not.toMatch(/visibility:\s*'/);
  });

  test('a post Fedizen won\'t show this reader is simply absent; the others are kept', async () => {
    const g = graphql(() => ({ data: { me: me(), s0: node('01A'), s1: null }, errors: [notFound('s1')] }));
    const found = await readStatusBatch('token-a', 'ann', ['01A', '01GONE'], g);
    expect([...found!.keys()]).toEqual(['01A']);
  });

  test('something that isn\'t a plain post under that id (a poll, a boost, another id) is left for the Mastodon API', async () => {
    const g = graphql(() => ({ data: { me: me(), s0: node('01A', { object: { __typename: 'Poll', id: '01A' } }), s1: node('01B', { verb: { verb: 'Boost' } }), s2: node('01OTHER') } }));
    const found = await readStatusBatch('token-a', 'ann', ['01A', '01B', '01C'], g);
    expect([...found!.entries()]).toEqual([['01A', null], ['01B', null], ['01C', null]]);
  });

  test('nothing is used unless me is the linked account', async () => {
    const g = graphql(() => ({ data: { me: me('someone-else'), s0: node('01A') } }));
    expect(await readStatusBatch('token-a', 'ann', ['01A'], g)).toBeNull();
    const signedOut = graphql(() => ({ data: { me: null, s0: node('01A') } }));
    expect(await readStatusBatch('token-a', 'ann', ['01A'], signedOut)).toBeNull();
    // With no linked handle known, nothing is even asked.
    const none = graphql(() => ({ data: {} }));
    expect(await readStatusBatch('token-a', null, ['01A'], none)).toBeNull();
    expect(none.asked).toHaveLength(0);
  });

  test('any other error, or an answer of the wrong shape, uses nothing', async () => {
    const denied = graphql(() => ({ data: { me: me(), s0: null }, errors: [{ code: 'unauthorized', message: 'no', path: ['s0'] }] }));
    expect(await readStatusBatch('token-a', 'ann', ['01A'], denied)).toBeNull();
    const nested = graphql(() => ({ data: { me: me(), s0: node('01A') }, errors: [{ code: 'not_found', message: 'x', path: ['s0', 'subject'] }] }));
    expect(await readStatusBatch('token-a', 'ann', ['01A'], nested)).toBeNull();
    const odd = graphql(() => ({ data: { me: me(), s0: { id: 7 } } }));
    expect(await readStatusBatch('token-a', 'ann', ['01A'], odd)).toBeNull();
  });

  test('ids that could change a path or a query are never sent', async () => {
    const g = graphql(vars => ({ data: { me: me(), ...Object.fromEntries(Object.keys(vars).map(k => [`s${k.slice(2)}`, node(vars[k]!)])) } }));
    const found = await readStatusBatch('token-a', 'ann', ['01A', '../x', 'a"b', '', '01A'], g);
    expect(Object.values(g.asked[0]!.variables)).toEqual(['01A']);
    expect(found?.size).toBe(1);
  });
});

describe('the GraphQL transport', () => {
  const ok = { document: '{ s0: status(id:"x") { id } }', operation: 'query' as const, accessToken: 'token-a', validate: (d: unknown) => d };
  test('a partial answer is refused unless asked for, and only for not-found', async () => {
    const g = graphql(() => ({ data: { s0: null }, errors: [notFound('s0')] }));
    await expect(requestBonfireGraphQL({ ...ok, ...g })).rejects.toMatchObject({ kind: 'graphql' });
    expect(await requestBonfireGraphQL({ ...ok, ...g, tolerateNotFound: true })).toEqual({ s0: null });
    await expect(requestBonfireGraphQL({ ...ok, ...g, operation: 'mutation', tolerateNotFound: true })).rejects.toMatchObject({ kind: 'graphql' });
  });

  test('a grant retired while a query waits for room is never sent', async () => {
    const { accountKey, retireAccountGrant } = await import('../src/lib/fedizen-rate-limit');
    const g = graphql(() => ({ data: { ok: true } }));
    // Room opens in a moment: fill the minute with requests about to leave it.
    const realNow = Date.now;
    for (let i = 0; i < FEDIZEN_INSTANCE_BUDGET.perWindow; i++) fedizenGraphqlBudget.spend(realNow() - FEDIZEN_INSTANCE_BUDGET.windowMs + 150);
    const pending = requestBonfireGraphQL({ ...ok, ...g, accessToken: 'token-retiring' }).catch(e => e);
    await new Promise(r => setTimeout(r, 20));
    retireAccountGrant(await accountKey('token-retiring'));
    expect(await pending).toMatchObject({ kind: 'http', status: 401 });
    expect(g.asked).toHaveLength(0);
    // No request used the place it waited for, so the place is given back: only the 54 that filled the minute remain.
    expect(fedizenGraphqlBudget.snapshot().inWindow).toBeLessThanOrEqual(FEDIZEN_INSTANCE_BUDGET.perWindow - 1);
  });

  test('GraphQL has its own minute: spent, a query is refused here without being sent; a write still goes', async () => {
    const g = graphql(() => ({ data: { ok: true } }));
    for (let i = 0; i < FEDIZEN_INSTANCE_BUDGET.perWindow; i++) fedizenGraphqlBudget.spend();
    const error = await requestBonfireGraphQL({ ...ok, ...g }).catch(e => e);
    expect(error).toBeInstanceOf(BonfireGraphQLError);
    expect(error).toMatchObject({ kind: 'http', status: 429 });
    expect(g.asked).toHaveLength(0);
    await requestBonfireGraphQL({ ...ok, ...g, operation: 'mutation' });
    expect(g.asked).toHaveLength(1);
    // The Mastodon API's minute is untouched by any of it.
    expect(fedizenInstanceBudget.snapshot().inWindow).toBe(0);
  });
});

describe('the posts replies answer', () => {
  const realFetch = globalThis.fetch, real = { ...parentBatch };
  afterEach(() => { globalThis.fetch = realFetch; Object.assign(parentBatch, real, { offUntil: 0 }); });
  const reply = (id: string, to: string): FedizenPost => ({ id, statusId: id, author: 'Ann', handle: '@ann@fedizen.net', paragraphs: ['a reply'], url: `https://fedizen.net/post/${id}`, replyTo: { statusId: to } } as FedizenPost);
  const parent = (id: string): FedizenPost => ({ id, statusId: id, author: 'Ben', handle: '@ben@fedizen.net', paragraphs: ['the post'], url: `https://fedizen.net/post/${id}` } as FedizenPost);
  const restStatus = (id: string) => ({ id, url: `https://fedizen.net/post/${id}`, content: '<p>from the Mastodon API</p>', created_at: '2026-11-30T10:00:00Z', account: { id: '01ACC', acct: 'ben', display_name: 'Ben' } });
  const countingRest = () => {
    const read: string[] = [];
    globalThis.fetch = mock(async (url: RequestInfo | URL) => {
      const m = /\/api\/v1\/statuses\/([^/?]+)$/.exec(String(url));
      if (m) { read.push(m[1]!); return new Response(JSON.stringify(restStatus(m[1]!))); }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    return read;
  };
  const page = Array.from({ length: 12 }, (_, i) => reply(`01R${i}`, `01P${i}`));

  test('where owner GraphQL reads are accepted: all twelve from one request, no Mastodon API reads', async () => {
    const read = countingRest();
    let batches = 0;
    Object.assign(parentBatch, { enabled: () => true, read: async (_t: string, ids: string[]) => { batches += 1; return new Map(ids.map(id => [id, parent(id)])); } });
    const out = await withArticleAuthors(page, 500, 'token-a');
    expect(batches).toBe(1);
    expect(read).toEqual([]);
    expect(out.every(p => p.replyTo?.post?.paragraphs[0] === 'the post')).toBe(true);
    expect(fedizenInstanceBudget.snapshot().inWindow).toBe(0);
  });

  test('only what the batch showed but couldn\'t carry is read from the Mastodon API', async () => {
    const read = countingRest();
    Object.assign(parentBatch, { enabled: () => true, read: async (_t: string, ids: string[]) => new Map<string, FedizenPost | null>(ids.map(id => [id, id === '01P3' ? null : parent(id)]).filter(([id]) => id !== '01P5') as never) });
    const out = await withArticleAuthors(page, 500, 'token-a');
    expect(read).toEqual(['01P3']);
    expect(out[3]!.replyTo?.post?.paragraphs[0]).toBe('from the Mastodon API');
    // The one Fedizen didn't show this reader stays out, as before.
    expect(out[5]!.replyTo?.post).toBeUndefined();
  });

  test('off, they are read one by one as before; a failed batch rests for ten minutes rather than cost a request a page', async () => {
    const read = countingRest();
    Object.assign(parentBatch, { enabled: () => false });
    await withArticleAuthors(page.slice(0, 3), 500, 'token-a');
    expect(read.sort()).toEqual(['01P0', '01P1', '01P2']);
    read.length = 0; resetRateLimitState();
    let batches = 0;
    Object.assign(parentBatch, { enabled: () => true, read: async () => { batches += 1; return null; } });
    await withArticleAuthors(page.slice(3, 5), 500, 'token-b');
    await withArticleAuthors(page.slice(5, 7), 500, 'token-b');
    expect(batches).toBe(1);
    expect(read.sort()).toEqual(['01P3', '01P4', '01P5', '01P6']);
  });
});
