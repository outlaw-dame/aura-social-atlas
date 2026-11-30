import { accountKey, accountReadEpoch, isCurrentReadEpoch, isUsableAccountGrant } from './fedizen-rate-limit';

/**
 * The last conversation each account read whole, kept a while on the server, so a conversation that was readable a
 * few minutes ago still opens when Fedizen (or Atlas's share of its per-minute limit) can't answer right now: the
 * reader sees what was there, marked as not up to date, and the page keeps trying.
 *
 * Private: kept per account (by the hash of its token, never the token), in this process's memory only, never shared
 * with another account. Never served after the account changed anything (a like, a block, a reconnect: its read epoch,
 * fedizen-rate-limit.ts) or lost its grant, so a block or a disconnect is never undone by an older copy. Bounded.
 */
const KEEP_MS = 15 * 60_000, MAX = 300;
type Entry<T> = { at: number; epoch: object; value: T };
const kept = new Map<string, Entry<unknown>>();

const keyOf = (account: string, statusId: string) => `${account}\u0000${statusId}`;

export async function keepConversation<T>(token: string, statusId: string, value: T): Promise<void> {
  const account = await accountKey(token);
  const key = keyOf(account, statusId);
  kept.delete(key);
  kept.set(key, { at: Date.now(), epoch: accountReadEpoch(account), value });
  while (kept.size > MAX) kept.delete(kept.keys().next().value!);
}

/** The kept copy and how old it is, when it may still be shown to this account. */
export async function keptConversation<T>(token: string, statusId: string): Promise<{ value: T; ageMs: number } | null> {
  const account = await accountKey(token);
  const key = keyOf(account, statusId);
  const hit = kept.get(key) as Entry<T> | undefined;
  if (!hit) return null;
  const ageMs = Date.now() - hit.at;
  if (ageMs > KEEP_MS || !isUsableAccountGrant(account) || !isCurrentReadEpoch(account, hit.epoch)) {
    kept.delete(key);
    return null;
  }
  return { value: hit.value, ageMs };
}

export function _resetKeptConversations(): void { kept.clear(); }
