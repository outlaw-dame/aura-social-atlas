import { describe, expect, test } from 'bun:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { mayRenderThreadBody, type ThreadBodyWitness } from '../src/lib/thread-render-authority';

const first = { post: { id: 'p', paragraphs: ['previous owner-only body'] }, descendants: [] };
const view: ThreadBodyWitness<typeof first> = {
  id: 'p', ownerId: 'owner-a', epoch: 1, readerId: 'reader-a', source: first,
};
const base = { ownerId: 'owner-a', statusId: 'p', epoch: 1, readerId: 'reader-a',
  data: first, isError: false };

describe('synchronous thread render authorization', () => {
  test('only the exact current provider-authorized result can render', () => {
    expect(mayRenderThreadBody(view, base)).toBe(true);
    expect(mayRenderThreadBody(view, { ...base, ownerId: 'owner-b' })).toBe(false);
    expect(mayRenderThreadBody(view, { ...base, statusId: 'q' })).toBe(false);
    expect(mayRenderThreadBody(view, { ...base, epoch: 2 })).toBe(false);
    expect(mayRenderThreadBody(view, { ...base, readerId: 'reader-b' })).toBe(false);
    expect(mayRenderThreadBody(view, { ...base, data: { ...first } })).toBe(false);
    expect(mayRenderThreadBody(view, { ...base, isError: true })).toBe(false);
    expect(mayRenderThreadBody(null, base)).toBe(false);
    expect(mayRenderThreadBody(view, { ...base, data: undefined })).toBe(false);
    expect(mayRenderThreadBody(view, { ...base, data: { ...first, post: null } }))
      .toBe(false);
  });

  test('a genuine TanStack refetch failure retains prior data; error MUST override it', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ['fedizen-thread', 'owner-a', 'p', 'reader-a', 1] as const;
    qc.setQueryData(key, first);
    const observer = new QueryObserver(qc, {
      queryKey: key,
      queryFn: async (): Promise<typeof first> => { throw new Error('provider unavailable'); },
      retry: false,
      staleTime: 0,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      const result = await observer.refetch();
      expect(result.isError).toBe(true);
      expect(result.data).toBe(first);
      expect(mayRenderThreadBody(view, { ...base, data: result.data, isError: result.isError }))
        .toBe(false);
    } finally {
      unsubscribe();
      qc.clear();
    }
  });
});
