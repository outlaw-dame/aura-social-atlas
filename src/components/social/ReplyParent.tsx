import { useState, type ReactNode } from 'react';
import { selectedImageAlt, type FedizenPost } from '@/lib/fedizen-feed';
import { shortAgo } from '@/lib/feed-types';
import { canOpen, openAuthor } from './PostPeople';
import { ProfileHoverCard } from './ProfileHoverCard';
import { PostBody } from './PostBody';
import { useLiveAvatar } from './useLiveAvatar';
import { replyParentFallback } from '@/lib/reply-parent-preview';
import { isPublicHttpsUrl } from '@/lib/article-author';
import { TranslationLineView, usePostTranslation } from './useTranslation';

/**
 * When the provider did not supply a readable parent (blocked, deleted,
 * unavailable or the bounded hydration budget expired), do not infer which
 * cause it was or disclose any parent content or author details.
 */
export function ReplyParentUnavailable() {
  return <p className="atlas-reply-parent-body text-muted-foreground" role="note">In reply to another post · Parent preview unavailable</p>;
}

/**
 * The post a reply answers, above the reply in a feed, joined to it by a thread line (as Ivory and Phanpy show a
 * reply's context; Bonfire's own feed only says "reply in thread"). Compact: avatar, name, time, a few lines of text
 * and the first image. `Gate` applies the reader's keyword filters to it, as to any post (desktop or phone gate).
 */
export function ReplyParent({ post: original, onTag, Gate, onSettings }: { post: FedizenPost; onTag: (tag: string) => void; Gate: (props: { post: FedizenPost; children: ReactNode }) => ReactNode; /** Opens Settings → Intelligence (a translation problem's fix). */ onSettings?: () => void }) {
  // Translated as the reply under it is: by itself when it's in a language the reader doesn't read, and together with
  // the reply when the reader asks for either (the card's TranslationScope).
  const tr = usePostTranslation(original);
  const p = tr.shown;
  const avatar = useLiveAvatar(p.avatar, p.actor);
  const ago = shortAgo(p.date);
  const fallback = replyParentFallback(p);
  const originalLink = isPublicHttpsUrl(p.url) && new URL(p.url).pathname !== '/' ? p.url : undefined;
  const face = avatar.src
    ? <img src={avatar.src} alt="" width={32} height={32} loading="lazy" referrerPolicy="no-referrer" onError={avatar.onError} className="atlas-reply-parent-avatar atlas-avatar" />
    : <span aria-hidden="true" className="atlas-reply-parent-avatar atlas-avatar atlas-reply-parent-initial">{p.author.charAt(0)}</span>;
  const who = <>{face}<span className="atlas-reply-parent-who"><b>{p.author}</b> <span>{p.handle}</span></span></>;
  // The reader's filters judge what the author wrote, never a translation of it (as for every other post).
  return <Gate post={original}><section className="atlas-reply-parent" aria-label={`In reply to ${p.author}`}>
    <div className="atlas-reply-parent-head">
      {canOpen(p)
        ? <ProfileHoverCard target={{ actor: p.actor, acct: p.acct, name: p.author }}><button type="button" className="atlas-author-button atlas-author-fill" onClick={() => openAuthor(p)} aria-label={`${p.author} ${p.handle}. Open their profile`}>{who}</button></ProfileHoverCard>
        : <span className="atlas-author-button atlas-author-fill">{who}</span>}
      {ago && <span className="atlas-reply-parent-time">{ago}</span>}
    </div>
    <div className="atlas-reply-parent-body" ref={tr.ref} lang={tr.shownLang}>
      {p.cw ? <p className="atlas-reply-parent-cw">Content warning: {p.cw}</p>
        : <PostBody post={p} onTag={onTag} limit={4} />}
      {!p.cw && fallback && <p className="atlas-reply-parent-preview">{fallback}</p>}
      <TranslationLineView line={tr.line} onSettings={onSettings ?? (() => undefined)} className="is-compact" />
      {!p.cw && !p.sensitive && p.image && <img src={p.image} alt={selectedImageAlt(p) ?? ''} loading="lazy" referrerPolicy="no-referrer" className="atlas-reply-parent-image" />}
      {!p.cw && fallback && originalLink && <a href={originalLink} target="_blank" rel="noopener noreferrer nofollow ugc" referrerPolicy="no-referrer" className="atlas-post-link">View original post</a>}
    </div>
  </section></Gate>;
}

/**
 * An image's description (alt text), as Mastodon and Ivory show it: an ALT badge under the image that opens the
 * description. The image's own alt attribute carries it for screen readers either way; a translated post shows the
 * translated description.
 */
export function AltText({ text, phone = false }: { text?: string; phone?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!text?.trim()) return null;
  return <div className={`atlas-alt${phone ? ' is-phone' : ''}`}>
    <button type="button" className="atlas-alt-badge" aria-expanded={open} onClick={e => { e.stopPropagation(); setOpen(o => !o); }}>ALT</button>
    {open && <p className="atlas-alt-text">{text}</p>}
  </div>;
}
