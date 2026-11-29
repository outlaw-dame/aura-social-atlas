/**
 * A high-volume stream of failed SSR requests must not saturate Railway logs
 * or hide the first actual failure. Emit at most 10 sanitized failure lines
 * per active minute plus one count-only summary for suppressed errors.
 *
 * No incoming exception, token, URL, request or user identifier is accepted.
 * A failed logger can never rethrow inside server error middleware.
 */
export class BoundedFailureLog {
  private since: number | null = null;
  private emitted = 0;
  private suppressed = 0;

  constructor(
    private readonly sink: (message: string, counters?: { count: number }) => void =
      (message, counters) => console.error(message, ...(counters ? [counters] : [])),
    private readonly windowMs = 60_000,
    private readonly maxMessages = 10,
  ) {}

  record(now = Date.now()): void {
    if (this.since === null || now < this.since || now - this.since >= this.windowMs) {
      if (this.suppressed) {
        try { this.sink('Atlas unhandled request failures suppressed', { count: this.suppressed }); }
        catch { /* logging must not create a recursive failure */ }
      }
      this.since = now;
      this.emitted = 0;
      this.suppressed = 0;
    }
    if (this.emitted >= this.maxMessages) {
      this.suppressed++;
      return;
    }
    this.emitted++;
    try { this.sink('Atlas unhandled request failure (details suppressed)'); }
    catch { /* no recursive error from the logger itself */ }
  }
}
export const serverFailureLog = new BoundedFailureLog();
