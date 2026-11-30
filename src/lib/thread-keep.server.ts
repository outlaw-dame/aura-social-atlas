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

/** Taken before the conversation is read: what it is kept under, so a write while it is read or enriched voids it. */
export type ConversationPin = { account: string; epoch: object };
export async function pinConversation(token: string): Promise<ConversationPin> {
  const account = await accountKey(token);
  return { account, epoch: accountReadEpoch(account) };
}

/** Keeps a conversation read whole, unless the account wrote anything (or lost its grant) since it was pinned. */
export function keepConversation<T>(pin: ConversationPin, statusId: string, value: T): boolean {
  if (!isUsableAccountGrant(pin.account) || !isCurrentReadEpoch(pin.account, pin.epoch)) return false;
  const key = keyOf(pin.account, statusId);
  kept.delete(key);
  kept.set(key, { at: Date.now(), epoch: pin.epoch, value });
  while (kept.size > MAX) kept.delete(kept.keys().next().value!);
  return true;
}

/** Fedizen said the post is gone (or not this reader's to see): its kept copy is dropped, never shown again. */
export async function forgetConversation(token: string, statusId: string): Promise<void> {
  kept.delete(keyOf(await accountKey(token), statusId));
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
