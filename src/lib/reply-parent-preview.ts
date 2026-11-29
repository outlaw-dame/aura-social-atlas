import type { FedizenPost } from './fedizen-feed';

/**
 * Bonfire sometimes returns a fully authorized parent with no text. Lemmy
 * Page/link posts can have a preview or media but no Mastodon-style content.
 * Never fabricate original text, and never show media behind a content warning.
 */
export function replyParentFallback(p: Pick<FedizenPost, 'paragraphs' | 'rich' | 'cw' | 'sensitive' | 'image' | 'video' | 'pollState' | 'linkTitle' | 'longform'>): string | null {
  if (p.cw || p.paragraphs.some(x => x.trim()) || p.rich?.length) return null;
  if (p.longform?.title) return p.longform.title;
  if (p.linkTitle?.trim()) return p.linkTitle.trim().slice(0, 200);
  if (p.sensitive) return 'Sensitive media — open the original post to view';
  if (p.video) return 'Video attached to the original post';
  if (p.image) return 'Image attached to the original post'; // A broken remote image must not leave an empty parent.
  if (p.pollState) return 'Poll attached to the original post';
  return 'No text preview available for the original post';
}
