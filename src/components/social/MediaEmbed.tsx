import { useEffect, useMemo, useRef, useState } from 'react';
import type { PostArticle } from '@/lib/fedizen-feed';
import { attachEmbedSlot, closeEmbed, detachEmbedSlot, playEmbed, setEmbedCollapsed, useEmbedPlayer } from '@/lib/embed-player';
import { mediaEmbedFor, type MediaEmbed } from '@/lib/media-embeds';
import { RichLink } from './RichLink';

/** Twitch's documented minimum iframe viewport: 400 × 300 CSS pixels. */
export const TWITCH_MIN_WIDTH = 400;

/** Twitch requires Atlas's own host; do not use a remote script to discover it. */
function useParentHost(): string {
  const [host, setHost] = useState('');
  useEffect(() => { setHost(window.location.hostname); }, []);
  return host;
}

/** Exact provider recognition, independent of whether its iframe can fit. */
export const isPlayableLink = (url?: string) => !!mediaEmbedFor(url, 'atlas.invalid');

function PlayGlyph() {
  return <svg viewBox="0 0 24 24" aria-hidden="true" width="22" height="22"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.6-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" fill="currentColor" /></svg>;
}

/**
 * A link to YouTube, Spotify, Apple Music and the rest, played by the service's own player. Until the reader taps Play
 * it's a local facade and nothing is fetched from the service (no artwork, no favicon, no creator avatar). Play
 * authorizes exactly this canonical player URL: the one player for all of Atlas (EmbedStage) then draws it over this
 * card's box while it's on screen and docks it when it isn't, so it keeps playing while the reader scrolls on or opens
 * other pages. A refreshed post whose link changed shows its facade again: a different player needs a new Play. One
 * thing plays at a time (media-focus). Twitch's player needs at least 400 × 300 pixels: narrower, the card links out.
 */
export function MediaEmbedCard({ article, embed }: { article: PostArticle; embed: MediaEmbed }) {
  const player = useEmbedPlayer();
  // Authorized for exactly this URL (the store's key is the player's src).
  const mine = player.now?.key === embed.src;
  const slot = useRef<HTMLDivElement>(null);
  /** Whether Twitch's player fits this card; unknown until measured. */
  const [twitchFits, setTwitchFits] = useState<boolean | null>(null);
  useEffect(() => {
    if (embed.provider !== 'twitch') return;
    const el = slot.current;
    if (!el) return;
    const measure = () => setTwitchFits(el.getBoundingClientRect().width >= TWITCH_MIN_WIDTH);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [embed.provider]);
  const canInline = embed.provider !== 'twitch' || twitchFits === true;
  // A Twitch card that became too narrow while it played can't show Twitch's player any more: stop it.
  useEffect(() => { if (mine && twitchFits === false) closeEmbed(); }, [mine, twitchFits]);
  // While this link is the one playing, this card's box is a place for it.
  useEffect(() => {
    const el = slot.current;
    if (!mine || !el) return;
    attachEmbedSlot(embed.src, el);
    return () => detachEmbedSlot(embed.src, el);
  }, [mine, embed.src]);
  const play = () => { if (canInline) playEmbed({ key: embed.src, embed, title: article.title, url: article.url }, slot.current); };
  // Only the post the player is drawn in place of (no stage on this page) plays it itself, once.
  const inPlace = mine && !player.now?.hosted && player.slots[0] === slot.current;
  const label = article.title ? `Play “${article.title}” on ${embed.name}` : `Play on ${embed.name}`;
  const stage = embed.provider === 'twitch'
    ? { aspectRatio: '4 / 3', minHeight: '300px' }
    : embed.kind === 'video'
      ? { aspectRatio: String(embed.aspect ?? 16 / 9) }
      : { height: `${embed.height ?? 152}px` };
  return <div className={`atlas-embed atlas-embed-${embed.kind}${embed.kind === 'video' && (embed.aspect ?? 1.7) < 1 ? ' is-portrait' : ''}`} data-provider={embed.provider}>
    <div ref={slot} className={`atlas-embed-stage${mine ? ' is-playing' : ''}`} style={stage}>
      {mine && !inPlace
        // The player is drawn over this box; while it's docked, the box says where it went.
        ? <button type="button" className="atlas-embed-away" onClick={() => setEmbedCollapsed(false)}>{player.now?.hosted ? 'Playing in the mini player' : 'Playing in another post'}</button>
        : inPlace
        // No stage on this page: play in place, as before the mini player.
        ? <iframe src={embed.src} title={article.title ? `${embed.name}: ${article.title}` : `${embed.name} player`} allow={embed.allow}
            sandbox={embed.sandbox} allowFullScreen referrerPolicy="strict-origin-when-cross-origin" className="atlas-embed-frame" />
        : canInline
          ? <button type="button" className="atlas-embed-facade" onClick={play} aria-label={label}>
              {embed.kind === 'audio' && <span className="atlas-embed-text">
                <small>{embed.name}</small>
                {article.title && <b>{article.title}</b>}
                {article.provider && article.provider !== embed.name && <span>{article.provider}</span>}
              </span>}
              <span className="atlas-embed-play"><PlayGlyph /></span>
            </button>
          : <a href={article.url} target="_blank" rel="noopener noreferrer" className="external atlas-embed-facade atlas-embed-external"
              aria-label={`Open ${article.title || embed.name} on ${embed.name} — inline player needs at least 400 pixels`}>
              <span className="atlas-embed-text"><small>{embed.name}</small><b>Open on Twitch</b><span>Player needs at least 400 × 300 pixels</span></span>
            </a>}
    </div>
    {embed.kind === 'video'
      ? <RichLink article={{ ...article, image: undefined }} kicker={embed.name} localOnly={!mine} />
      : <>
          {article.authors?.length ? <RichLink article={{ ...article, image: undefined, description: undefined }} kicker={embed.name} localOnly={!mine} /> : null}
          <a href={article.url} target="_blank" rel="noopener noreferrer" className="external atlas-embed-open">Open in {embed.name}</a>
        </>}
  </div>;
}

/** Local, consent-free facade for every recognized provider, including Twitch
 * during SSR (whose actual embedding host becomes available after hydration). */
export function MediaOrLink({ article, kicker }: { article: PostArticle; kicker?: string }) {
  const parent = useParentHost();
  const embed = useMemo(() => mediaEmbedFor(article.url, parent || 'atlas.invalid'), [article.url, parent]);
  if (embed) return <MediaEmbedCard key={embed.src} article={article} embed={embed} />;
  return article.title ? <RichLink article={article} kicker={kicker} /> : null;
}
