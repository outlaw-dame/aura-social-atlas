/** Request-scoped original consent for private REST batches. No global token
 * registry, positive authorization lease or browser-supplied identity.
 * AsyncLocalStorage propagates through nested enrichment and queue waits.
 * The scope is retired when its outer batch finishes; detached work cannot
 * use a previous grant to start fresh provider requests.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { accountKey } from './fedizen-rate-limit';
import type { OwnerConnection, OwnerReadBatch } from './fedizen-owner-batch-witness.server';

export type OwnerReadDispatch = {
  account: string;
  cachePartition: string;
  active(): boolean;
  mayDispatch(): Promise<boolean>;
};
const storage = new AsyncLocalStorage<OwnerReadDispatch>();

export function currentOwnerReadDispatch(): OwnerReadDispatch | undefined {
  return storage.getStore();
}

export async function withOwnerReadDispatch<T>(
  ownerId: string, connection: OwnerConnection, authority: OwnerReadBatch,
  run: () => Promise<T>,
): Promise<T> {
  const account = await accountKey(connection.access_token);
  let live = true;
  const scope: OwnerReadDispatch = {
    account,
    cachePartition: JSON.stringify([ownerId, connection.cache_generation ?? null]),
    active: () => live,
    mayDispatch: async () => {
      if (!live) return false;
      try { return (await authority.mayPublish()) === true && live; }
      catch { return false; }
    },
  };
  try { return await storage.run(scope, run); }
  finally { live = false; }
}
