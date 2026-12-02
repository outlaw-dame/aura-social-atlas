/** Browser-safe helpers for the standard post actions (reply audience and mention, counts). */
import type { FedizenPost } from './fedizen-feed';

/** The audience a reply goes to: the post's own. A group post read from Fedizen's public feed is public; a post whose
 *  audience Fedizen didn't say is answered unlisted, which is never wider than public. */
export const replyVisibility = (p: Pick<FedizenPost, 'visibility' | 'id'>): NonNullable<FedizenPost['visibility']> =>
  p.visibility ?? (p.id.startsWith('g-') ? 'public' : 'unlisted');

export const AUDIENCE_LABEL: Record<NonNullable<FedizenPost['visibility']>, string> = {
  public: 'Public', unlisted: 'Quiet public', private: 'Followers only', direct: 'Only people mentioned',
};

/** The person's handle starts the reply, as in every Mastodon client. Fedizen's own accounts are written short. */
export const replyMention = (handle: string) => {
  const h = handle.replace(/^@/, '');
  if (!/^[^@\s]+(@[^@\s]+)?$/.test(h)) return '';
  return `@${h.endsWith('@fedizen.net') ? h.slice(0, -'@fedizen.net'.length) : h} `;
};

/**
 * Who a reply starts by mentioning, as Mastodon's composer does: the author, then everyone the post mentions, once
 * each, leaving out the person replying (their own handle, when known).
 */
export const replyMentions = (p: Pick<FedizenPost, 'handle' | 'mentions'>, me?: string | null) => {
  const mine = me ? replyMention(me).trim().toLowerCase() : '';
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of [p.handle, ...(p.mentions ?? []).map(m => m.acct)]) {
    const m = replyMention(h ?? '').trim();
    if (!m || m.toLowerCase() === mine || seen.has(m.toLowerCase())) continue;
    seen.add(m.toLowerCase());
    out.push(m);
  }
  return out.length ? `${out.join(' ')} ` : '';
};

/** How widely each audience reaches. A reply goes no wider than the post it answers (Mastodon's rule). */
export const AUDIENCE_REACH: Record<NonNullable<FedizenPost['visibility']>, number> = { public: 3, unlisted: 2, private: 1, direct: 0 };

/** 1234 → "1.2K", as in the app's other counts. */
export const compactCount = (n: number) => (n <= 0 ? '' : new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n));

/**
 * Whether a reply may be started: only when who may see the post is known (Fedizen said so with the post, or it is a
 * group post read from Fedizen's public feed). A post read without its audience (native Home's GraphQL cards, posts
 * read together in one GraphQL request) can't be answered until its full details arrive; postOnFedizen checks the
 * audience again with Fedizen before sending in any case.
 */
export const canReplyTo = (p: Pick<FedizenPost, 'visibility' | 'id' | 'statusId'>): boolean =>
  !!p.statusId && (!!p.visibility || p.id.startsWith('g-'));
