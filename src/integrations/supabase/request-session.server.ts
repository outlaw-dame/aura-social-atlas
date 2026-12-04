/** Request-scoped authenticated Atlas session, independent of the Fedizen grant.
 * No token registry or positive cache. A failed check retires this request
 * permanently; detached work may never reauthorize itself.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
type Check = () => Promise<boolean>;
type Scope = { owner: string; verify: Check };
const storage = new AsyncLocalStorage<Scope>();

/** Undefined only outside authenticated server-function middleware (e.g. an
 * independently authorized API route or background service). Never infer
 * identity from a bearer, request input or another active request.
 */
export function capturedRequestSession(owner: string): Check | undefined {
  const scope = storage.getStore();
  if (!scope) return undefined;
  return scope.owner === owner ? scope.verify : async () => false;
}

export async function withRequestSession<T>(
  owner: string, check: Check, run: () => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  let open = true;
  let denied = false;
  const active = () => open && !denied && !signal?.aborted;
  const verify = async () => {
    if (!active()) return false;
    try {
      if ((await check()) !== true) denied = true;
    } catch { denied = true; }
    return active();
  };
  try {
    return await storage.run({owner, verify}, async () => {
      if (!active()) throw new Error('Unauthorized: Session has ended');
      const result = await run();
      // Suppress the entire result if logout occurred while the handler was
      // running. Never automatically replay a potentially committed mutation.
      if (!(await verify())) throw new Error('Unauthorized: Session has ended');
      return result;
    });
  } finally { open = false; }
}
