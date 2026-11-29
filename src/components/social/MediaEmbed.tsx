import { useEffect, useMemo, useRef, useState } from 'react';
import type { PostArticle } from '@/lib/fedizen-feed';
import { attachEmbedSlot, detachEmbedSlot, playEmbed, setEmbedCollapsed, useEmbedPlayer } from '@/lib/embed-player';
import { mediaEmbedFor, type MediaEmbed } from '@/lib/media-embeds';
import { RichLink } from './RichLink';

/** Atlas's own host, which Twitch's player requires; known only in the browser, so read after mount. */
function useParentHost(): string {
  const [host, setHost] = useState('');
  useEffect(() => { setHost(window.location.hostname); }, []);
  return host;
}

/** Whether a link is one Atlas can play in place (src/lib/media-embeds.ts). */
export const isPlayableLink = (url?: string) => !!mediaEmbedFor(url, 'atlas.invalid');

function PlayGlyph() {
  return <svg viewBox="0 0 24 24" aria-hidden="true" width="22" height="22"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.6-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" fill="currentColor" /></svg>;
}

/**
 * A link to YouTube, Spotify, Apple Music and the rest, played in place by the service's own player. Until the
 * reader taps Play it's a picture with a play button and nothing is fetched from the service (as Mastodon's own
 * cards do); then the service's player loads in the same space, so nothing below moves, and keeps playing while the
 * reader scrolls on or opens other pages (EmbedStage docks it). One thing plays at a time: starting this closes any
 * other embed and pauses Atlas's own podcast and video players, and they close this one (an iframe can't be paused
 * from outside, so it's unloaded). The preview's title, summary and verified creators
 * stay under a video; music players show their own title, so only the creators and a link to the service follow.
 */
export function MediaEmbedCard({ article, embed }: { article: PostArticle; embed: MediaEmbed }) {
  const player = useEmbedPlayer();
  const mine = player.now?.key === embed.src;
  const slot = useRef<HTMLDivElement>(null);
  const [imageOk, setImageOk] = useState(true);
  // While this link is the one playing, this card's box is its home: the player (EmbedStage, one for all of Atlas)
  // sits over it while it's on screen, and docks when it isn't or this card goes away.
  useEffect(() => {
    const el = slot.current;
    if (!mine || !el) return;
    attachEmbedSlot(embed.src, el);
    return () => detachEmbedSlot(embed.src, el);
  }, [mine, embed.src]);
  const play = () => playEmbed({ key: embed.src, embed, title: article.title, url: article.url }, slot.current);
  const image = article.image && imageOk ? article.image : undefined;
  const label = article.title ? `Play “${article.title}” on ${embed.name}` : `Play on ${embed.name}`;
  const stage = embed.kind === 'video'
    ? { aspectRatio: String(embed.aspect ?? 16 / 9) }
    : { height: `${embed.height ?? 152}px` };
  return <div className={`atlas-embed atlas-embed-${embed.kind}${embed.kind === 'video' && (embed.aspect ?? 1.7) < 1 ? ' is-portrait' : ''}`} data-provider={embed.provider}>
    <div ref={slot} className={`atlas-embed-stage${mine ? ' is-playing' : ''}`} style={stage}>
      {mine && (player.now?.hosted || player.slots[0] !== slot.current)
        // The player is drawn over this box; while it's docked, the box says where it went.
        ? <button type="button" className="atlas-embed-away" onClick={() => setEmbedCollapsed(false)}>{player.now?.hosted ? 'Playing in the mini player' : 'Playing in another post'}</button>
        : mine && player.slots[0] === slot.current
        // No stage on this page: play in place, as before the mini player (in one post only, so it plays once).
        ? <iframe src={embed.src} title={article.title ? `${embed.name}: ${article.title}` : `${embed.name} player`} allow={embed.allow}
            sandbox={embed.sandbox} allowFullScreen referrerPolicy="strict-origin-when-cross-origin" className="atlas-embed-frame" />
        : <button type="button" className={`atlas-embed-facade${image ? ' has-image' : ''}`} onClick={play} aria-label={label}>
            {image && <img src={image} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setImageOk(false)} />}
            {embed.kind === 'audio' && image && <img className="atlas-embed-art" src={image} alt="" loading="lazy" referrerPolicy="no-referrer" />}
            {embed.kind === 'audio' && <span className="atlas-embed-text">
              <small>{embed.name}</small>
              {article.title && <b>{article.title}</b>}
              {article.provider && article.provider !== embed.name && <span>{article.provider}</span>}
            </span>}
            <span className="atlas-embed-play"><PlayGlyph /></span>
          </button>}
    </div>
    {embed.kind === 'video'
      ? <RichLink article={{ ...article, image: undefined }} kicker={embed.name} />
      : <>
          {article.authors?.length ? <RichLink article={{ ...article, image: undefined, description: undefined }} kicker={embed.name} /> : null}
          <a href={article.url} target="_blank" rel="noopener noreferrer" className="external atlas-embed-open">Open in {embed.name}</a>
        </>}
  </div>;
}

/** The link's player when Atlas can play it, else its ordinary preview (RichLink). */
export function MediaOrLink({ article, kicker }: { article: PostArticle; kicker?: string }) {
  const parent = useParentHost();
  const embed = useMemo(() => mediaEmbedFor(article.url, parent), [article.url, parent]);
  if (embed) return <MediaEmbedCard article={article} embed={embed} />;
  return article.title ? <RichLink article={article} kicker={kicker} /> : null;
}
