/**
 * A successful old conversation response may remain in TanStack Query's
 * data after a later network refetch fails. Retained data, even from the
 * same owner/grant, is NOT a fresh provider authorization.
 *
 * Keep this synchronous: React effects run after render and cannot prevent
 * one frame of replay after an identity or provider-result transition.
 */
export type ThreadBodyWitness<T> = {
  ownerId: string;
  id: string;
  epoch: number;
  readerId: string;
  source: T;
};

export function mayRenderThreadBody<T extends { post?: unknown | null }>(
  view: ThreadBodyWitness<T> | null,
  state: {
    ownerId: string | undefined;
    statusId: string | null;
    epoch: number;
    readerId: string;
    data: T | undefined;
    isError: boolean;
  },
): boolean {
  if (!view || !state.ownerId || !state.statusId || state.isError || !state.data?.post) return false;
  return view.ownerId === state.ownerId &&
    view.id === state.statusId &&
    view.epoch === state.epoch &&
    view.readerId === state.readerId &&
    view.source === state.data;
}
