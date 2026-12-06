import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { checkedOlderPage } from '../src/components/social/useOlderPages';

const source = (file: string) => readFileSync(file, 'utf8');

describe('P0 #344: provider-unverified personalized feed windows cannot be replayed', () => {
  test('older page transport errors must not turn into empty successful terminal pages', () => {
    const ok = { posts: [{ id: 'current' }], next: 'next' };
    expect(checkedOlderPage(ok)).toBe(ok);
    for (const error of ['unavailable', 'expired', 'rate-limited', 'needs-permission']) {
      expect(() => checkedOlderPage({ posts: [], next: 'old-cursor', error })).toThrow('Older feed page unavailable');
    }
  });

  test('older-page replay requires a post-mount success even if useId repeats on remount', () => {
    const s = source('src/components/social/useOlderPages.ts');
    expect(s).toContain('const instance = useId()');
    expect(s).toContain("queryKey: [...key, 'older', start ?? null, instance]");
    expect(s).toContain('staleTime: 0, gcTime: 0');
    expect(s).toContain('q.isFetchedAfterMount && q.isSuccess ? q.data?.pages : undefined;');
    expect(s).toContain("refetchOnMount: 'always'");
    expect(s).toContain('retry: false');
    expect(s).not.toContain('staleTime: 5 * 60_000');
  });

  test('Home, For You and Local open on what this device kept, then read Fedizen at once', () => {
    // Every kept post came from Fedizen as this person, with the audience Fedizen sent; a refresh shows it at once
    // (as Bluesky, Ice Cubes and Tusky do) and Fedizen's first page checks it straight away (home-snapshot.ts).
    const home = source('src/components/social/useFedizen.ts');
    expect(home).toContain('readHomeSnapshot(id)');
    expect(home).toContain('verifyView(keptNative.posts, freshNative.posts');
    expect(home).toContain("refetchOnMount: 'always'");
    // A different or lost account, or a switch of source, drops the kept copy.
    expect(home).toContain("safeHome.accountHandle !== restored.account");
    // Disconnect: the consent generation is only ever taken from Fedizen's own answer, never the kept copy.
    expect(home).toContain('const expectedConsentGeneration = safeHome?.consentGeneration;');
    const feeds = source('src/components/social/useFeeds.ts');
    expect(feeds).toContain("readKeptFeed<Awaited<ReturnType<typeof read>>>(id, 'foryou')");
    expect(feeds).toContain("readKeptFeed<Awaited<ReturnType<typeof read>>>(id, 'local')");
    // A kept copy is stale from the start, so Fedizen is read on opening.
    expect(feeds.match(/initialDataUpdatedAt: 0/g)?.length).toBe(2);
  });

  test('For You owner-scope refusal vetoes ALL parallel-source cards and old cursors', () => {
    const api = source('src/lib/fedizen.functions.ts');
    const first = api.slice(api.indexOf('export const getForYou ='), api.indexOf('const forYouCursors'));
    expect(first).toContain("fedizenGet(c.token, '/api/v1/timelines/home?limit=20', { freshProvider: true })");
    expect(first).toContain("fedizenGet(c.token, '/api/v1/followed_tags?limit=200', { freshProvider: true })");
    expect(first).toContain('for (const status of [home.status, followed.status])');
    expect(first).toContain("if (status === 401 || status === 403)");
    expect(first).toContain("const tagDenial = tagFeeds.find(t => t.status === 401 || t.status === 403)");
    expect(first).toContain("error: tagDenial === 401 ? 'expired' : 'needs-permission'");
    expect(first).toContain("return { posts: [], tags: [], groups: [], missing: []");
    const older = api.slice(api.indexOf('async function olderForYou('),
      api.indexOf('/** The hashtags the person follows'));
    expect(older).toContain("const providerDenial = [home?.status, ...tagFeeds.map(t => t.status)]");
    expect(older).toContain("error: providerDenial === 401 ? 'expired' : 'needs-permission'");
    expect(older).toContain('{ freshProvider: true }');
  });

  test('every owner-scoped tag/list/local page bypasses stale process response cache', () => {
    const api = source('src/lib/fedizen.functions.ts');
    const page = api.slice(api.indexOf('async function timelinePage('),
      api.indexOf('/** The connection for a personal read or write'));
    expect(page).toContain("{ freshProvider: true }");
  });

  test('latest Home and grouped notifications bypass Atlas microcached private bodies (#344)', () => {
    const api = source('src/lib/fedizen.functions.ts');
    const latest = api.slice(api.indexOf('export const getFedizenHomeLatest ='),
      api.indexOf('/** Feed enrichment lives', api.indexOf('export const getFedizenHomeLatest =')));
    expect(latest).toContain("fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20', { freshProvider: true })");
    expect(latest).toContain("fedizenGet(t.access_token, '/api/v1/notifications?limit=20', { freshProvider: true })");
    expect(latest).toContain('n?.status === 401 || n?.status === 403');
    expect(latest).toContain('ownerBatch.mayPublish()');
    expect(latest).not.toContain('keptHome(context.userId)');

    const activity = api.slice(api.indexOf('export const getGroupedNotifications ='),
      api.indexOf("/** The reader's own Fedizen account id"));
    expect(activity).toContain("`&max_id=${cursor}`");
    expect(activity).toContain('{ freshProvider: true }');
    expect(activity).toContain('ownerBatch.mayPublish()');
    expect(activity).toContain('if (!r || r.status !== 200)');
  });

  test('first Home and cursor reads get fresh provider authorization, with no stale server fallback', () => {
    const api = source('src/lib/fedizen.functions.ts');
    const first = api.slice(api.indexOf('export const getFedizenHome ='),
      api.indexOf('/**\n * Activity, grouped'));
    expect(first).toContain("fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20', { freshProvider: true })");
    expect(first).toContain("fedizenGet(t.access_token, '/api/v1/notifications?limit=20', { freshProvider: true })");
    expect(first).toContain('if (home.status !== 200 || notes.status === 401 || notes.status === 403)');
    expect(first).not.toContain('keptHome(context.userId)');
    expect(first).not.toContain('keepHome(context.userId');
    const older = api.slice(api.indexOf('export const getFedizenHomePage'),
      api.indexOf('export const getFedizenHomeLatest'));
    expect(older).toContain('{ freshProvider: true }');
    expect(older).toContain('if (!r || r.status !== 200) return { posts: []');
  });
});

describe('P0 #344 native status-detail hydration', () => {
  test('does not retain cross-refresh status bodies in component state', () => {
    const hook = source('src/components/social/useFedizen.ts');
    expect(hook).toContain('qc.getQueryState(key)?.dataUpdateCount ?? 0');
    expect(hook).toContain('qc.getQueryState(nativeKey)?.dataUpdateCount ?? 0');
    expect(hook).not.toContain('nativeDetailsQueryKey(id, q.dataUpdatedAt');
    expect(hook).toContain('withNativeDetails(merged, verifiedDetails?.posts, verifiedDetails?.deniedStatusIds)');
    expect(hook).toContain("verifiedDetails.status !== 'available' && verifiedDetails.status !== 'unavailable'");
    expect(hook).not.toContain('setReadDetails');
    expect(hook).not.toContain('readDetails[');
    expect(hook).toContain('details.isFetchedAfterMount && details.isSuccess');
  });
});
