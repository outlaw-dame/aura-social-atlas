/** Process-local invalidation signal. Fixed module-level subscribers, no
 * retained per-owner state, tokens, policy contents or public event channel.
 * Distributed delivery is not guaranteed by this hook. */
type Listener = (ownerId: string) => void;
const listeners = new Set<Listener>();

export function onModerationInvalidated(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function moderationInvalidated(ownerId: string): void {
  for (const listener of listeners) {
    try { listener(ownerId); } catch { /* optional delivery must not undo invalidation */ }
  }
}
