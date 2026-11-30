import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { localPageDigest, mayReuseFreshLocal, LOCAL_SYNC_DIGEST_RE } from '../src/lib/server-authoritative-local-sync';

const gen = 'f74cc6d6-37d1-4468-8b27-6bde6ce93962';
const second = '95f9cb4d-6441-4787-b7a4-87103216e048';
const fresh = { posts: [
  { id: 'fedizen-1', statusId: 'fedizen-1', paragraphs: ['Hello, Fediverse'], visibility: 'public',
    author: 'Alex', handle: '@alex@fedizen.net', url: 'https://fedizen.net/posts/fedizen-1' },
], next: 'https://fedizen.net/api/v1/timelines/local?max_id=old' };
const witness = async (overrides: Record<string, unknown> = {}) => {
  const digest = await localPageDigest(fresh);
  if (!digest) throw new Error('Fixture did not hash');
  return mayReuseFreshLocal({
    page: fresh, claimedDigest: digest, claimedGeneration: gen, generationBefore: gen,
    generationAfter: gen, grantBoundBefore: true, grantBoundAfter: true,
    fullProviderAnswer: true, ...overrides,
  });
};

describe('server-authoritative Local conditional protocol', () => {
  test('uses an exact SHA-256 of the complete normalized public page, not a browser-owned ETag', async () => {
    const digest = await localPageDigest(fresh);
    expect(digest).toMatch(LOCAL_SYNC_DIGEST_RE);
    expect(await localPageDigest({ ...fresh, kept: true })).toBe(digest);
    expect(await localPageDigest({ ...fresh, next: 'other' })).not.toBe(digest);
    expect(await localPageDigest({ ...fresh, posts: [{ ...fresh.posts[0], paragraphs: ['changed'] }] })).not.toBe(digest);
    expect(await localPageDigest({ ...fresh, posts: [{ ...fresh.posts[0], url: 'https://example.com/other' }] })).not.toBe(digest);
    expect(await localPageDigest({ ...fresh, posts: [...fresh.posts, { ...fresh.posts[0], id: 'new' }] })).not.toBe(digest);
    expect(await localPageDigest({ ...fresh, error: 'rate-limited' })).toBeNull();
    expect(await localPageDigest({ ...fresh, posts: [] })).toBeNull();
  });

  test('no private, unlisted, direct, nested private parent, quote, or unknown-visibility data can be conditionally accepted', async () => {
    for (const visibility of [undefined, null, 'private', 'unlisted', 'direct', 'followers']) {
      expect(await localPageDigest({
        posts: [{ ...fresh.posts[0], visibility }],
      })).toBeNull();
    }
    expect(await localPageDigest({ posts: [{ ...fresh.posts[0], replyTo: { post: { visibility: 'private' } } }] })).toBeNull();
    expect(await localPageDigest({ posts: [{ ...fresh.posts[0], quote: 'nested private words' }] })).toBeNull();
    expect(await localPageDigest({ posts: [{ ...fresh.posts[0], tombstone: true }] })).toBeNull();
    expect(await localPageDigest({ posts: [fresh.posts[0], { ...fresh.posts[0], visibility: 'private' }] })).toBeNull();
  });

  test('an unchanged response is eligible only with both fresh DB witnesses, exact grant and successful full provider read', async () => {
    expect(await witness()).toBe(true);
    for (const overrides of [
      { generationBefore: second }, { generationAfter: second },
      { claimedGeneration: second }, { generationBefore: null }, { generationAfter: null },
      { grantBoundBefore: false }, { grantBoundAfter: false },
      { fullProviderAnswer: false }, { claimedDigest: '0'.repeat(64) },
      { claimedDigest: 'not-a-digest' }, { page: { ...fresh, next: 'new-next' } },
      { page: { ...fresh, posts: [{ ...fresh.posts[0], visibility: 'private' }] } },
    ]) expect(await witness(overrides)).toBe(false);
  });

  test('server does not accept a browser digest before fetching the full Fedizen Local page', () => {
    const source = readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    const start = source.indexOf('export const getFedizenLocal = ');
    const end = source.indexOf('export const getCircleFeed = ', start);
    const route = source.slice(start, end);
    expect(route).toContain("middleware([requireSupabaseAuth])");
    expect(route).toContain('assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId)');
    expect(route).toContain("process.env['ATLAS_LOCAL_SYNC_MODE'] === 'verified'");
    expect(route).toContain('currentKey === first.grantKey');
    const fetchAt = route.indexOf("timelinePage(c.token, '/api/v1/timelines/local?limit=20'");
    const matchAt = route.indexOf('mayReuseFreshLocal({');
    expect(fetchAt).toBeGreaterThan(-1);
    expect(matchAt).toBeGreaterThan(fetchAt);
    expect(route).toContain('const last = await deviceCacheConnection(context.userId)');
    expect(route).toContain("if (r.status !== 200) return");
    expect(route).toContain('return { posts: [], unchanged: true as const };');
  });

  test('browser never reuses the old page after an in-flight moderation/revocation invalidation', () => {
    const source = readFileSync('src/components/social/useFeeds.ts', 'utf8');
    expect(source).toContain('device.status?.conditionalLocalEnabled');
    expect(source).toContain('saved?.kept === true');
    expect(source).toContain('current !== previousVisible');
    expect(source).toContain('fence !== device.fenceVersion');
    expect(source).toContain('epoch !== deviceCacheEpoch(id)');
    expect(source).toContain('(await localPageDigest(saved)) !== cached.digest');
    expect(source).toContain('lastServerResult.current = fresh');
    const fn = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    expect(fn).toContain('grantKey: key');
    const status = readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    const start = status.indexOf('export const getFedizenDeviceCacheStatus');
    const end = status.indexOf('export const startFedizenConnect', start);
    expect(status.slice(start, end)).not.toContain('grantKey:');
    expect(status.slice(start, end)).not.toContain('access_token');
  });
});
