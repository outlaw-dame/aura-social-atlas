import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { PostArticle } from '@/lib/fedizen-feed';
import { claimMedia, releaseMedia } from '@/lib/media-focus';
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

/** Reader gesture authorizes precisely one canonical iframe URL. A refreshed
 * article URL must return to the local facade; it may never load a different
 * provider's player without a new Play gesture. */
export function MediaEmbedCard({ article, embed }: { article: PostArticle; embed: MediaEmbed }) {
  const owner = useId();
  const frame = useRef<HTMLDivElement>(null);
  const [authorizedSrc, setAuthorizedSrc] = useState<string | null>(null);
  const [twitchFits, setTwitchFits] = useState(false);
  useEffect(() => () => releaseMedia(owner), [owner]);
  useEffect(() => {
    if (embed.provider !== 'twitch') return;
    const el = frame.current;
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
  const canInline = embed.provider !== 'twitch' || twitchFits;
  // Bound playback to the exact src even while this component is reused.
  // MediaOrLink also keys the component by src for state-free URL changes.
  const playing = authorizedSrc === embed.src && canInline;
  useEffect(() => {
    if (!canInline && authorizedSrc) { setAuthorizedSrc(null); releaseMedia(owner); }
  }, [canInline, authorizedSrc, owner]);
  const play = () => {
    if (!canInline) return;
    claimMedia(owner, () => setAuthorizedSrc(null));
    setAuthorizedSrc(embed.src);
  };
  const label = article.title ? `Play “${article.title}” on ${embed.name}` : `Play on ${embed.name}`;
  const stage = embed.provider === 'twitch'
    ? { aspectRatio: '4 / 3', minHeight: '300px' }
    : embed.kind === 'video'
      ? { aspectRatio: String(embed.aspect ?? 16 / 9) }
      : { height: `${embed.height ?? 152}px` };
  return <div className={`atlas-embed atlas-embed-${embed.kind}${embed.kind === 'video' && (embed.aspect ?? 1.7) < 1 ? ' is-portrait' : ''}`} data-provider={embed.provider}>
    <div ref={frame} className="atlas-embed-stage" style={stage}>
      {playing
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
      ? <RichLink article={{ ...article, image: undefined }} kicker={embed.name} localOnly={!playing} />
      : <>
          {article.authors?.length ? <RichLink article={{ ...article, image: undefined, description: undefined }} kicker={embed.name} localOnly={!playing} /> : null}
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
