import type { QueryClient } from '@tanstack/react-query';

/**
 * After the reader blocks or mutes someone (or a server), the replies read from other servers in an open conversation
 * (useThread: 'origin-replies') were filtered by the old moderation: drop them and read them again, cancelling any
 * read already on its way so an old answer can't bring them back. Only this reader's; other accounts are unaffected.
 */
export async function revokeOriginReplies(qc: QueryClient, userId: string): Promise<void> {
  const queryKey = ['origin-replies', userId];
  await qc.cancelQueries({ queryKey });
  await qc.resetQueries({ queryKey });
  // Every moderation change runs this: the block and mute lists behind Voices, articles and relay discovery too.
  await revokeHiddenAccounts(qc, userId);
}

/** The reader's complete block and mute lists (useVisibleItems), per Atlas account. */
export const hiddenAccountsKey = (userId: string | undefined) => ['fedizen-hidden-accounts', userId] as const;

/**
 * After a block or mute (of a person or a server) through Atlas: the lists read before it are dropped and read again,
 * cancelling any read already on its way so an old answer can't bring a blocked person back. Lists fed by them show
 * nothing until the new answer arrives (fail closed). Only this reader's; other accounts are unaffected.
 */
export async function revokeHiddenAccounts(qc: QueryClient, userId: string): Promise<void> {
  const queryKey = hiddenAccountsKey(userId);
  await qc.cancelQueries({ queryKey });
  await qc.resetQueries({ queryKey });
}
