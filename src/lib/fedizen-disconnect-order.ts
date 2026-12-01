/** Order the irreversible local withdrawal before any remote network attempt.
 * This pure coordinator is deliberately independent of Supabase, bearer
 * parsing and fetch, so delayed/failing provider races are deterministic.
 * A false CAS or thrown local error MUST NEVER send /oauth/revoke: the old
 * token might already have been replaced by the owner's new connection.
 * Revoke is attempted exactly once; the caller's provider function already
 * catches timeout/network failures and returns false.
 */
export async function withdrawThenRevoke(
  withdraw: () => Promise<boolean>,
  revoke: () => Promise<boolean>,
): Promise<boolean> {
  const removed = await withdraw();
  if (removed !== true) throw new Error('Fedizen connection changed during disconnect.');
  return revoke();
}

/** Check for a concurrently reconnected owner before attempting remote
 * OAuth revocation. Any replacement or unreadable canonical row blocks
 * revocation of a bearer the provider might have reissued. The resulting
 * decision is point-in-time, not a cross-process authorization lease.
 */
export async function mayRevokeAfterWithdrawal(
  hasReplacement: () => Promise<boolean>,
): Promise<boolean> {
  try { return (await hasReplacement()) === false; }
  catch { return false; }
}
