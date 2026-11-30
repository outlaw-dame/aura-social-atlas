import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

/** Source contract: inactive tab badges may subscribe to cached queries but must
 * not launch their own Fedizen REST/GraphQL loads. The view owns the fetch.
 * UI/staging tests remain necessary for runtime request counts. */
describe('Feeds tab request budget', () => {
  const source = readFileSync('src/components/social/useFeeds.ts', 'utf8');
  const start = source.indexOf('export function useFeedTabs(');
  const end = source.indexOf('/* ── Older pages', start);
  const controller = source.slice(start, end);

  test('tab controller observes cached queries without starting feeds', () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(controller).not.toContain('useForYou(');
    expect(controller).toContain("const forYou = useQuery<{ posts: FedizenPost[] }>({ queryKey: ['fedizen-foryou', uid], enabled: false });");
    expect(controller).toContain("const following = useQuery<FedizenHome>({ queryKey: ['fedizen-home', uid], enabled: false });");
    expect(controller).toContain("const native = useQuery<InfiniteData<NativeBonfireSnapshot>>({ queryKey: ['bonfire-native-home', uid], enabled: false });");
    expect(controller).toContain("const localMine = useQuery<{ posts: FedizenPost[]; error?: unknown }>({ queryKey: ['fedizen-local', uid], enabled: false });");
    expect(controller).toContain("const articlesFeed = useQuery<InfiniteData<RecentArticlesResult>>({ queryKey: ['bonfire-articles', 'feed'], enabled: false });");
  });

  test('the passive circle observer cannot query every pinned circle', () => {
    const circleObserver = controller.slice(controller.indexOf('const circles = useQueries('));
    expect(circleObserver).toContain('enabled: false, staleTime: 60_000,');
    expect(circleObserver).not.toContain('enabled: !!uid');
    expect(circleObserver).not.toContain('enabled: active');
    expect(controller).toContain("enabled: false, staleTime: 5 * 60_000");
  });
});
