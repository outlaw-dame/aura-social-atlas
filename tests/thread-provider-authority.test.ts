import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = (p: string) => readFileSync(p, 'utf8');
const thread = () => source('src/lib/fedizen.functions.ts').split('export const getFedizenThread = ')[1]?.split('export const getFollowRequests =')[0] ?? '';

describe('thread provider authorization and replay boundaries', () => {
  test('no server-side stale conversation fallback after failed root or context reads', () => {
    const s = thread();
    expect(s).toContain("if (!one || one.status !== 200)");
    expect(s).toContain("if (ctx?.status === 401 || ctx?.status === 403)");
    expect(s).toContain("return { ...empty, error: problem(ctx.status) }");
    expect(s).toContain("return { ...empty, post: fresh ?? post, error: 'unavailable'");
    expect(s).not.toContain('keptConversation');
    expect(s).not.toContain('keepConversation');
    expect(s).not.toContain('pinConversation');
    expect(s).not.toContain('stale:');
    expect(s).toContain('const startedAtEpoch = epoch.accountReadEpoch(account)');
    expect(s).toContain('captureOwnerGrantWitness(context.userId, c.token)');
    expect(s).toContain('mayPublishAfterDurableGrantCheck(mayPublish, grantWitness)');
    expect(s).toContain('epoch.isCurrentReadEpoch(account, startedAtEpoch)');
    expect(s).toContain("if (!(await mayPublishAfterDurableGrantCheck(mayPublish, grantWitness)))");
    expect((s.match(/mayPublishAfterDurableGrantCheck\(mayPublish, grantWitness\)/g) ?? []).length).toBe(2);
  });

  test('a new viewer mount or account/epoch must reauthorize before rendering a post seed', () => {
    const s = source('src/components/social/useThread.ts');
    expect(s).toContain("queryKey: ['fedizen-thread', id, statusId, readerId, cacheEpoch]");
    expect(s).toContain('subscribeDeviceCacheEpoch(id');
    expect(s).toContain('activeUser.current !== id');
    expect(s).toContain('deviceCacheEpoch(id) !== dispatchedEpoch');
    expect(s).toContain('selectThreadFrame(view, {');
    expect(s).toContain('ownerId: id, statusId, epoch: cacheEpoch, readerId, data: q.data');
    expect(s).toContain('isError: q.isError, deleted, arrivalAt: q.dataUpdatedAt,');
    expect(s).toContain('const focus = current?.data.post');
    expect(s).not.toContain('findCachedPost(');
  });

  test('partial context and transport failures do not resurrect earlier replies or origin query bodies', () => {
    const s = source('src/components/social/useThread.ts');
    expect(s).toContain('if (!live?.post) { setView(null); return; }');
    expect(s).toContain('v.readerId !== readerId || live.error');
    expect(s).toContain("queryKey: ['origin-replies', id, cacheEpoch, readerId");
    expect(s).toContain('!q.data?.error, staleTime: 0');
    expect(s).toContain('staleMs: undefined');
    // TanStack Query retains previous successful data after a rejected
    // refetch. Rendering that data is not an authorization verdict.
    expect(s).toContain('selectThreadFrame(view, {');
    // Similarly, a failed origin moderation refresh must not fall back to
    // old remote-origin replies on that same provider-authorized root.
    expect(s).toContain('mayDisplayOriginReplies(q.data, { isError: fromOrigin.isError, replies: fromOrigin.data?.replies })');
    expect(s).toContain('source: NonNullable<typeof q.data>');
    expect(s).toContain('source: live, data: r.shown');
  });

  test('direct status and context GETs both use the provider transport for each validation', () => {
    const server = thread();
    expect(server).toContain("fedizenGet(c.token, `/api/v1/statuses/${data.statusId}`");
    expect(server).toContain("fedizenGet(c.token, `/api/v1/statuses/${data.statusId}/context`");
    const transport = source('src/lib/fedizen.server.ts');
    const micro = source('src/lib/fedizen-microcache.ts');
    expect(transport).toContain('const requiresProviderRead = isStatus || !!opts.freshProvider');
    expect(micro).toContain('if (/^\\/api\\/v1\\/statuses\\/[^/?]+(?:\\/context)?$/.test(path)) return 0;');
  });
});
