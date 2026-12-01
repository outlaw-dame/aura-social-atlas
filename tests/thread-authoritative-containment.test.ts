import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(path, 'utf8');
const source = () => {
  const api = read('src/lib/fedizen.functions.ts');
  return api.slice(api.indexOf('export const getFedizenThread ='),
    api.indexOf('/** People asking to follow you', api.indexOf('export const getFedizenThread =')));
};

describe('P0 #344: private conversations require current provider authorization', () => {
  test('old caller bearer is witnessed before either private network read', () => {
    const s = source();
    expect(s).toContain('beginOwnerReadBatch(context.userId, c.grant)');
    expect(s.indexOf('beginOwnerReadBatch(context.userId, c.grant)'))
      .toBeLessThan(s.indexOf('const [one, ctx] = await Promise.all'));
    expect(s).toContain('if (!ownerBatch) return { ...empty, error:');
    expect(s).toContain('ownerBatch.mayPublish()');
    expect(s).toContain("const opts = data.refresh ? {} : { foreground: true };");
    expect(s).toContain('{ ...opts, freshProvider: true }');
    expect(s.match(/freshProvider: true/g)?.length).toBe(2);
  });

  test('outage, 429 and provider denial do not replay a previously kept private thread', () => {
    const s = source();
    for(const forbidden of [
      'keep.keptConversation(', 'keep.keepConversation(', 'keep.pinConversation(',
      'stale: { ageMs:', 'thread-keep.server',
    ]) expect(s).not.toContain(forbidden);
    expect(s).toContain('const fallback = (error: Problem');
    expect(s).toContain('...empty, error,');
    expect(s).toContain('if (!one || one.status !== 200) return fallback(');
    expect(s).toContain('if (ctx?.status === 401 || ctx?.status === 403)');
    expect(s).toContain('return { ...empty, error: problem(ctx.status) };');
  });

  test('a fresh status may appear without uncertified old replies, never the other way around', () => {
    const s = source();
    expect(s).toContain('const [fresh] = await withArticleAuthorsAndFaces([post], 1500);');
    expect(s).toContain("return { ...empty, post: fresh, error: 'unavailable' as const");
    expect(s).toContain('if (!(await ownerBatch.mayPublish()))');
    expect(s).not.toContain('...k.value');
  });

  test('client never replays a local seed or prior query result before fresh per-mount success', () => {
    const hook = read('src/components/social/useThread.ts');
    expect(hook).toContain("staleTime: 0, gcTime: 0, refetchOnMount: 'always', retry: false");
    expect(hook).toContain('q.isFetchedAfterMount && q.isSuccess');
    expect(hook).toContain('setView(null);');
    expect(hook).toContain('if (!v || v.id !== statusId || live.error)');
    expect(hook).toContain('!q.data?.error && fromOrigin.data?.replies.length');
    expect(hook).toContain("enabled: !!id && !!origin && origin.host !== 'fedizen.net' && !!current && !q.data?.error");
    expect(hook).toContain('const focus = current?.data.post;');
    expect(hook).not.toContain('findCachedPost(');
    expect(hook).not.toContain('seed?.statusId === statusId');
    expect(hook).not.toContain('staleMs: q.data?.stale?.ageMs');
  });
});
