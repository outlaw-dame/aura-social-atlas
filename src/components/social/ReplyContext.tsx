import type { FedizenPost } from '@/lib/fedizen-feed';
import { AUDIENCE_LABEL, replyVisibility } from '@/lib/post-actions';

/**
 * Above a reply in the composer, what it answers, as iOS mail and Mastodon clients show it: the author's picture and
 * name, and the start of the post (its content warning instead, when it has one, so the composer doesn't reveal what
 * the author hid), and which audience the reply keeps.
 */
export function ReplyContext({ post, phone = false }: { post: FedizenPost; phone?: boolean }) {
  const text = post.cw?.trim() ? `Content warning: ${post.cw.trim()}` : post.paragraphs.join(' ').trim();
  const audience = replyVisibility(post);
  return <figure className={`atlas-reply-context${phone ? ' is-phone' : ''}`} aria-label={`Replying to ${post.author}`}>
    {post.avatar && (/^https:\/\//i.test(post.avatar) || /^\/(?![/\\])/.test(post.avatar))
      ? <img src={post.avatar} alt="" width={32} height={32} loading="lazy" referrerPolicy="no-referrer" className="atlas-reply-context-face" />
      : <span className="atlas-reply-context-face" aria-hidden="true">{post.author.charAt(0)}</span>}
    <figcaption>
      <span className="atlas-reply-context-who"><b>Replying to {post.author}</b> <small>{post.handle}</small></span>
      {text && <span className="atlas-reply-context-text">{text}</span>}
      <small className="atlas-reply-context-audience">{AUDIENCE_LABEL[audience]} at most, like the post</small>
    </figcaption>
  </figure>;
}
