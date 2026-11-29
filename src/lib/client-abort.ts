/**
 * A client can close an HTTP connection while React streams server-rendered
 * HTML. Node/srvx then aborts the incoming request with either an AbortError
 * or ECONNRESET. It is not a new server failure and should not trigger a
 * second HTML error render (or thousands of recursive error log lines).
 *
 * Check the bounded cause chain only; never log exception contents. A true
 * upstream failure is still routed to the normal sanitized 500 response.
 */
export function clientDisconnected(error: unknown, incomingSignalAborted: boolean): boolean {
  // An upstream fetch can also fail with AbortError or ECONNRESET. Only
  // the actual HTTP request's aborted signal establishes that its caller
  // disconnected. Never suppress a real upstream 500 as an empty 499.
  if (!incomingSignalAborted) return false;
  let value = error;
  const seen = new Set<object>();
  for (let depth = 0; depth < 4; depth++) {
    if (!value || typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    const e = value as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    if (e.name === 'AbortError' ||
      e.code === 'ECONNRESET' ||
      (e.message === 'aborted' && e.code !== 'ETIMEDOUT')) return true;
    value = e.cause;
  }
  return false;
}
