/**
 * A successful old conversation response may remain in TanStack Query's
 * data after a later network refetch fails. Retained data, even from the
 * same owner/grant, is NOT a fresh provider authorization.
 *
 * Keep this synchronous: React effects run after render and cannot prevent
 * one frame of replay after an identity or provider-result transition.
 */
import { reconcile, type ThreadData } from './thread-live';
import type { FedizenPost } from './fedizen-feed';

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

/** Authorize and reconcile a NEW result during render. A changed successful
 * provider response must never unmount the conversation (losing scroll and
 * expanded branches) while React's effect updates the stored view. */
export type ProviderThreadBody = {
  post: FedizenPost | null; ancestors: FedizenPost[]; descendants: FedizenPost[]; error?: string;
};
export type ThreadRenderFrame<T extends ProviderThreadBody> = ThreadBodyWitness<T> & {
  data: ThreadData; arrived: ReadonlyMap<string, number>;
};
export function selectThreadFrame<T extends ProviderThreadBody>(
  view: ThreadRenderFrame<T> | null,
  state: {
    ownerId: string | undefined; statusId: string | null; epoch: number;
    readerId: string; data: T | undefined; isError: boolean; deleted: ReadonlySet<string>;
  },
): ThreadRenderFrame<T> | null {
  if (!view || !state.ownerId || !state.statusId || state.isError || !state.data?.post ||
    view.ownerId !== state.ownerId || view.id !== state.statusId ||
    view.epoch !== state.epoch || view.readerId !== state.readerId) return null;
  if (mayRenderThreadBody(view, state)) return view;
  const fresh: ThreadData = {
    post: state.data.post, ancestors: state.data.ancestors, descendants: state.data.descendants,
  };
  // An incomplete context can authorize its fresh root, but none of the
  // prior result's ancestors or replies.
  return {
    ...view, source: state.data,
    data: state.data.error ? fresh :
      reconcile(view.data, fresh, { deleted: state.deleted, complete: true }).shown,
    ...(state.data.error ? { arrived: new Map<string, number>() } : {}),
  };
}
