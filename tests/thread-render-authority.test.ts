import { describe, expect, test } from 'bun:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { mayRenderThreadBody, selectThreadFrame, mayDisplayOriginReplies, type ThreadBodyWitness } from '../src/lib/thread-render-authority';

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

describe('successful provider refresh preserves mounted conversation', () => {
  const post = (id: string, content: string) => ({
    id, statusId: id, author: 'Fixture', handle: '@fixture',
    url: 'https://example.org/@fixture/' + id, paragraphs: [content],
  });
  const initial = {
    post: post('root', 'first'), ancestors: [],
    descendants: [post('r1', 'deleted externally'), post('r2', 'prior edit')],
  };
  const refreshed = {
    post: post('root', 'fresh'), ancestors: [],
    descendants: [post('r2', 'edited body'), post('r3', 'arrived')],
  };
  const frame = {
    id: 'root', ownerId: 'owner', epoch: 1, readerId: 'reader',
    source: initial, data: initial, arrived: new Map<string, number>(),
  };
  const state = {
    ownerId: 'owner', statusId: 'root', epoch: 1, readerId: 'reader',
    data: refreshed, isError: false, deleted: new Set<string>(),
    arrivalAt: 1_800_000_000_000,
  };

  test('new successful data reconciles synchronously instead of unmounting', () => {
    const result = selectThreadFrame(frame, state);
    expect(result).not.toBeNull();
    expect(result?.source).toBe(refreshed);
    expect(result?.readerId).toBe('reader');
    expect(result?.data.post.paragraphs).toEqual(['fresh']);
    expect(result?.data.descendants.map(p => p.statusId)).toEqual(['r1', 'r2', 'r3']);
    expect(result?.data.descendants[0].tombstone).toBe(true);
    expect(result?.data.descendants[0].paragraphs).toEqual([]);
    expect(result?.data.descendants[1].paragraphs).toEqual(['edited body']);
    expect(result?.data.descendants[2].paragraphs).toEqual(['arrived']);
    expect(result?.arrived.get('r3')).toBe(1_800_000_000_000);
    expect(result?.arrived.has('r2')).toBe(false);
  });
  test('failed fetch, changed viewer, or removed root still withholds content', () => {
    expect(selectThreadFrame(frame, { ...state, isError: true, data: initial })).toBeNull();
    expect(selectThreadFrame(frame, { ...state, ownerId: 'other' })).toBeNull();
    expect(selectThreadFrame(frame, { ...state, epoch: 2 })).toBeNull();
    expect(selectThreadFrame(frame, { ...state, data: { ...refreshed, post: null } })).toBeNull();
  });
  test('partial provider context displays only the new root', () => {
    const partial = {
      post: post('root', 'new root'), ancestors: [],
      descendants: [], error: 'unavailable',
    };
    const result = selectThreadFrame(frame, { ...state, data: partial });
    expect(result?.data.post.paragraphs).toEqual(['new root']);
    expect(result?.data.descendants).toEqual([]);
    expect(result?.arrived.size).toBe(0);
  });
});

// A disabled React Query retains previous data and isError:false; the
// provider's incomplete root-only result must override that retained body.
describe('remote-origin reply replay after provider context denial', () => {
  test('last successful origin data cannot render when Fedizen context is incomplete', () => {
    const oldOrigin = { isError: false, replies: [{ id: 'old-body' }] };
    const root = { post: { id: 'root' }, error: 'unavailable' };
    expect(mayDisplayOriginReplies(root, oldOrigin)).toBe(false);
    expect(mayDisplayOriginReplies({ post: null }, oldOrigin)).toBe(false);
    expect(mayDisplayOriginReplies({ post: { id: 'root' }, error: 'needs-permission' }, oldOrigin)).toBe(false);
    expect(mayDisplayOriginReplies({ post: { id: 'root' } }, oldOrigin)).toBe(true);
    expect(mayDisplayOriginReplies({ post: { id: 'root' } }, { ...oldOrigin, isError: true })).toBe(false);
  });
});
