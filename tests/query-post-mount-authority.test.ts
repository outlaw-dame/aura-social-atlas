import { afterEach, describe, expect, test } from 'bun:test';
import { InfiniteQueryObserver, QueryClient, QueryObserver } from '@tanstack/react-query';

type Page = { posts: string[] };
const clients: QueryClient[] = [];
afterEach(() => { for (const c of clients.splice(0)) c.clear(); });

/** Exercise the REAL QueryObserver semantics used by Atlas #344 guards.
 * No browser or provider token: every page is synthetic dummy data.
 */
describe('TanStack post-mount owner feed admission', () => {
  test('old successful query-cache body is withheld until a new provider fetch settles', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.push(client);
    const key = ['fedizen-home', 'dummy-owner-A'];
    client.setQueryData<Page>(key, { posts: ['old-unauthorized-body'] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let requests = 0;
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: async (): Promise<Page> => {
        requests++;
        await gate;
        return { posts: ['new-provider-body'] };
      },
      staleTime: 0, gcTime: 0, retry: false,
      refetchOnMount: 'always',
    });
    const renderable = () => {
      const q = observer.getCurrentResult();
      return q.isFetchedAfterMount && q.isSuccess ? q.data?.posts ?? [] : [];
    };
    const unsub = observer.subscribe(() => {});
    try {
      expect(observer.getCurrentResult().data?.posts).toEqual(['old-unauthorized-body']);
      expect(renderable()).toEqual([]); // critical: no stale paint while request is pending
      release();
      await observer.refetch();
      expect(requests).toBeGreaterThanOrEqual(1);
      expect(renderable()).toEqual(['new-provider-body']);
    } finally { release(); unsub(); observer.destroy(); }
  });

  test('failed current-provider refresh does not reauthorize previous cached bodies', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.push(client);
    const key = ['fedizen-home', 'dummy-owner-B'];
    client.setQueryData<Page>(key, { posts: ['deleted-previous-body'] });
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: async (): Promise<Page> => { throw new Error('unavailable'); },
      staleTime: 0, gcTime: 0, retry: false,
      refetchOnMount: 'always',
    });
    const unsub = observer.subscribe(() => {});
    try {
      await observer.refetch({ throwOnError: false });
      const q = observer.getCurrentResult();
      expect(q.isFetchedAfterMount && q.isSuccess ? q.data?.posts ?? [] : []).toEqual([]);
    } finally { unsub(); observer.destroy(); }
  });
  test('an older-page reader must revalidate even if a later remount repeats the same useId key', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.push(client);
    // Simulates two readers at the same React tree position: useId can
    // repeat across remounts. Security cannot depend on identifier novelty.
    const key = ['fedizen-home', 'dummy-owner-C', 'older', 'cursor', 'same-tree-path-id'];
    client.setQueryData(key, {
      pages: [{ posts: ['old-unauthorized-older-body'], next: undefined as string | undefined }],
      pageParams: ['cursor'],
    });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let requests = 0;
    const observer = new InfiniteQueryObserver(client, {
      queryKey: key,
      initialPageParam: 'cursor',
      queryFn: async (): Promise<{ posts: string[]; next?: string }> => {
        requests++;
        await gate;
        return { posts: ['fresh-older-provider-body'] };
      },
      getNextPageParam: (last: { posts: string[]; next?: string }) => last.next,
      staleTime: 0, gcTime: 0, retry: false,
      refetchOnMount: 'always',
    });
    const renderable = () => {
      const q = observer.getCurrentResult();
      return q.isFetchedAfterMount && q.isSuccess
        ? q.data?.pages.flatMap(p => p.posts) ?? [] : [];
    };
    const unsub = observer.subscribe(() => {});
    try {
      expect(observer.getCurrentResult().data?.pages[0]?.posts).toEqual(['old-unauthorized-older-body']);
      expect(renderable()).toEqual([]);
      release();
      await observer.refetch();
      expect(requests).toBeGreaterThanOrEqual(1);
      expect(renderable()).toEqual(['fresh-older-provider-body']);
    } finally { release(); unsub(); observer.destroy(); }
  });

});
