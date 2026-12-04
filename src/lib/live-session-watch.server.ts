/**
 * A bounded, per-active-reader continuation check for Supabase-authenticated
 * live HTTP streams. The JWT was verified on the original request; this
 * reuses its captured Supabase session, never a newer token from the browser.
 *
 * Supabase Auth confirmations are coalesced and cached for 15 seconds by
 * confirmStreamSession; scheduled checks bypass that lease. At most one periodic check per reader can be pending;
 * timeout/refusal stops that reader, not other sessions of the same owner.
 * No credentials or owner IDs are logged.
 */
export const LIVE_SESSION_RECHECK_MS = 15_000;
export const LIVE_SESSION_TIMEOUT_MS = 2_500;

export async function boundedLiveSessionCheck(
  check: () => Promise<boolean>,
  timeoutMs = LIVE_SESSION_TIMEOUT_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(check).then(v => v === true, () => false),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Stop the callback on cancellation; never let a stale check close a newer reader. */
export function watchLiveSession(
  check: (forceFresh?: boolean) => Promise<boolean>,
  withdraw: () => void,
  intervalMs = LIVE_SESSION_RECHECK_MS,
): () => void {
  let stopped = false, checking = false;
  const tick = async () => {
    if (stopped || checking) return;
    checking = true;
    const allowed = await boundedLiveSessionCheck(() => check(true));
    checking = false;
    if (stopped || allowed) return;
    stop();
    try { withdraw(); } catch { /* never leak or block stream cleanup */ }
  };
  const timer = setInterval(() => { void tick(); }, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  }
  return stop;
}
