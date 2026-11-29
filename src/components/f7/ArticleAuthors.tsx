import { useState } from 'react';
import { Icon, Link } from 'framework7-react';
import { CREDIT_LABEL, attributionNote } from '@/lib/article-author';
import type { FediAuthor } from '@/lib/article-author';
import type { PostArticle } from '@/lib/fedizen-feed';
import { openFediProfile } from '@/lib/fedi-profile';
import { VideoPlayer } from '@/components/social/VideoPlayer';
import { MediaOrLink, isPlayableLink } from '@/components/social/MediaEmbed';
import { EpisodePlayer } from './EpisodePlayer';

/**
 * Phone: the article a post links to and its verified authors ("More from"), as on desktop. Each author opens their
 * profile inside Atlas; the note says how Atlas verified them.
 */
export function ArticleCard({ article }: { article?: PostArticle }) {
  if (article?.episode) return <EpisodePlayer episode={article.episode} />;
  if (article?.video) return <VideoPlayer video={article.video} />;
  // YouTube, Spotify, Apple Music…: played in place, even without a preview (src/lib/media-embeds.ts).
  const playable = isPlayableLink(article?.url);
  if (!article || !(article.title || article.authors?.length || article.byline || playable)) return null;
  const host = (() => { try { return new URL(article.url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  const authors = article.authors ?? [];
  return <div className="atlas-article">
    {(article.title || playable) && <MediaOrLink article={article} kicker={authors[0]?.work === 'episode' ? `Podcast episode · ${article.provider || host}` : undefined} />}
    {/* With a preview, its card carries the creators; these rows are for a credit without one. */}
    {!article.title && !playable && <AuthorRows authors={authors} />}
    {!article.title && !playable && !authors.length && article.byline && <p className="atlas-article-note">By {article.byline}</p>}
  </div>;
}

/** An author's picture, or their initial when there is none or it won't load (a server that refuses hotlinking). */
function RowAvatar({ a }: { a: FediAuthor }) {
  const [broken, setBroken] = useState(false);
  return a.avatar && !broken
    ? <img src={a.avatar} alt="" width={36} height={36} referrerPolicy="no-referrer" loading="lazy" onError={() => setBroken(true)} />
    : <span className="atlas-activity-initial" aria-hidden="true">{a.name.charAt(0)}</span>;
}

/** Phone "More from" rows for verified authors, and the note on how Atlas verified them (as desktop's AuthorCards). */
export function AuthorRows({ authors }: { authors?: FediAuthor[] }) {
  if (!authors?.length) return null;
  return <>
    {authors.map(a => <Link key={a.acct} onClick={() => openFediProfile(a)} className="atlas-article-author" aria-label={`${CREDIT_LABEL[a.work ?? 'article']}: ${a.name} (${a.acct})`}>
      <RowAvatar a={a} />
      <span><small>{CREDIT_LABEL[a.work ?? 'article']}</small><b>{a.name}</b><small>{a.acct}</small></span><Icon ios="f7:chevron_right" md="material:chevron_right" />
    </Link>)}
    <p className="atlas-article-note">{attributionNote(authors[0])}</p>
  </>;
}
