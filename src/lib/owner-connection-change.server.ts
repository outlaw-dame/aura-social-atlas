/**
 * Synchronous, process-local hook for an authenticated owner's connection
 * replacement/withdrawal. Active live transports subscribe at module load;
 * the canonical grant mutation never imports a socket or Durable Stream SDK.
 * There are only a fixed number of module-level subscribers, not one per
 * account. Cross-process authorization still requires #325.
 */
type OwnerCleanup = (ownerId: string) => void;
const cleanups = new Set<OwnerCleanup>();

export function onLocalOwnerConnectionChange(cleanup: OwnerCleanup): () => void {
  cleanups.add(cleanup);
  return () => { cleanups.delete(cleanup); };
}

export function localOwnerConnectionChanged(ownerId: string): void {
  for (const cleanup of cleanups) {
    try { cleanup(ownerId); }
    catch {
      // A broken optional stream must never prevent durable DB withdrawal.
      // No account ID, grant, token, URL, or provider response in logs.
      console.warn('Atlas local live cleanup failed');
    }
  }
}
