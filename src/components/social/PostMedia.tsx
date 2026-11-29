import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { FediVideo } from '@/lib/fedi-video';
import { claimMedia, releaseMedia } from '@/lib/media-focus';
import { openMediaViewer } from '@/lib/media-viewer';
import { viewerItems, type PostAudio, type PostMedia as PostImage, type ViewerItem } from '@/lib/post-media';
import { VideoPlayer } from './VideoPlayer';
import { ViewableMedia } from './ViewableMedia';
import { AltText } from './ReplyParent';

/** What a post carries that PostMediaView shows: its video, its images (or one preview image), its sounds, and the
 *  descriptions they point into (translated with the post). */
export type MediaPost = {
  video?: FediVideo; videoAltIndex?: number;
  media?: PostImage[]; image?: string; imageSize?: { w: number; h: number };
  audio?: PostAudio[]; alt?: string[];
};

/** Whether a post has media PostMediaView would show (so a sensitive veil is never drawn over nothing). */
export function hasPostMedia(p: MediaPost): boolean {
  return !!p.video || viewerItems(p).length > 0 || (p.audio ?? []).some(a => /^https:\/\//i.test(a.url) || /^\/(?![/\\])/.test(a.url));
}

/**
 * A post's media, the same on phone and desktop (the card puts it behind its content warning and the sensitive veil):
 * its video or GIF with its description; its images, one shown whole or several in a swipeable carousel; and its
 * sounds. Tapping an image opens the media viewer at that image. Every description has an ALT badge.
 */
export function PostMediaView({ post: p, phone = false, imageClassName, imageStyle }: {
  post: MediaPost; phone?: boolean;
  /** The single image's look, as each card already draws it. */
  imageClassName?: string; imageStyle?: React.CSSProperties;
}) {
  const items = viewerItems(p);
  const videoAlt = p.video ? (p.videoAltIndex !== undefined ? p.alt?.[p.videoAltIndex] : undefined) ?? p.video.alt : undefined;
  const sounds = (p.audio ?? []).filter(a => /^https:\/\//i.test(a.url) || /^\/(?![/\\])/.test(a.url));
  if (!p.video && !items.length && !sounds.length) return null;
  return <div className={`atlas-post-media${phone ? ' is-phone' : ''}`}>
    {p.video && <><VideoPlayer video={p.video} /><AltText text={videoAlt} phone={phone} /></>}
    {items.length === 1
      ? <><ViewableMedia items={items}><img className={imageClassName} style={items[0].focus ? { ...imageStyle, objectPosition: items[0].focus } : imageStyle} src={items[0].preview ?? items[0].url} alt={items[0].alt ?? ''} loading="lazy" referrerPolicy="no-referrer"
          {...(items[0].w && items[0].h ? { width: items[0].w, height: items[0].h } : {})} /></ViewableMedia><AltText text={items[0].alt} phone={phone} /></>
      : items.length > 1 && <Gallery items={items} phone={phone} />}
    {sounds.map((a, i) => <Sound key={a.url + i} sound={a} alt={a.altIndex !== undefined ? p.alt?.[a.altIndex] : undefined} phone={phone} />)}
  </div>;
}

/** Instagram, Threads and Bluesky show a post's photos as a row to swipe through, at one shape (the first photo's,
 *  between 4:5 and 1.91:1, as Instagram crops them), with dots and a count. */
const shapeOf = (items: ViewerItem[]) => {
  const f = items.find(i => i.w && i.h);
  return Math.min(1.91, Math.max(0.8, f ? f.w! / f.h! : 4 / 3));
};

function Gallery({ items, phone }: { items: ViewerItem[]; phone: boolean }) {
  const track = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  const n = items.length;
  const go = (i: number) => {
    const el = track.current;
    if (!el) return;
    const to = Math.max(0, Math.min(n - 1, i));
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Right-to-left pages scroll the other way.
    const dir = getComputedStyle(el).direction === 'rtl' ? -1 : 1;
    el.scrollTo({ left: dir * to * el.clientWidth, behavior: reduce ? 'auto' : 'smooth' });
  };
  const onScroll = () => {
    const el = track.current;
    if (el && el.clientWidth) setAt(Math.max(0, Math.min(n - 1, Math.round(Math.abs(el.scrollLeft) / el.clientWidth))));
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const rtl = track.current && getComputedStyle(track.current).direction === 'rtl';
    go(at + ((e.key === 'ArrowRight') !== !!rtl ? 1 : -1));
  };
  return <>
    {/* no-swipeback / no-swipe-panel: Framework7 leaves a swipe here to the carousel, not going back or opening the side panel. */}
    <div className={`atlas-gallery no-swipeback no-swipe-panel${phone ? ' is-phone' : ''}`} role="group" aria-roledescription="carousel" aria-label={`${n} images`} onKeyDown={onKey}>
      <div ref={track} className="atlas-gallery-track" style={{ aspectRatio: String(shapeOf(items)) }} onScroll={onScroll}>
        {items.map((m, i) => <div key={m.url + i} className="atlas-gallery-slide" role="group" aria-roledescription="slide" aria-label={`${i + 1} of ${n}`}>
          <button type="button" className="atlas-gallery-open" aria-haspopup="dialog" tabIndex={i === at ? 0 : -1}
            aria-label={m.alt ? `View image ${i + 1} of ${n}: ${m.alt}` : `View image ${i + 1} of ${n}`}
            onClick={e => { e.preventDefault(); e.stopPropagation(); void openMediaViewer(items, i, e.currentTarget.querySelector('img')); }}>
            <img src={m.preview ?? m.url} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} style={m.focus ? { objectPosition: m.focus } : undefined} />
          </button>
        </div>)}
      </div>
      <span className="atlas-gallery-count" aria-hidden="true">{at + 1}/{n}</span>
      {!phone && at > 0 && <button type="button" className="atlas-gallery-nav is-prev" aria-label="Previous image" onClick={e => { e.stopPropagation(); go(at - 1); }}><ChevronLeft aria-hidden="true" /></button>}
      {!phone && at < n - 1 && <button type="button" className="atlas-gallery-nav is-next" aria-label="Next image" onClick={e => { e.stopPropagation(); go(at + 1); }}><ChevronRight aria-hidden="true" /></button>}
    </div>
    <div className="atlas-gallery-dots" aria-hidden="true">{items.map((m, i) => <span key={m.url + i} className={i === at ? 'is-on' : undefined} />)}</div>
    <p className="atlas-sr-only" aria-live="polite">{`Image ${at + 1} of ${n}`}</p>
    <AltText key={at} text={items[at]?.alt} phone={phone} />
  </>;
}

/** A sound attached to a post: the browser's own player, with its cover. Starting it pauses anything else playing. */
function Sound({ sound, alt, phone }: { sound: PostAudio; alt?: string; phone: boolean }) {
  const ref = useRef<HTMLAudioElement>(null);
  const owner = useRef(`post-audio-${Math.random().toString(36).slice(2)}`).current;
  useEffect(() => () => releaseMedia(owner), [owner]);
  return <figure className="atlas-sound">
    {sound.cover && /^https:\/\//i.test(sound.cover) && <img src={sound.cover} alt="" loading="lazy" referrerPolicy="no-referrer" className="atlas-sound-cover" />}
    <audio ref={ref} controls preload="none" src={sound.url} aria-label={alt ? `Audio: ${alt}` : 'Audio'}
      onPlay={() => claimMedia(owner, () => ref.current?.pause())} />
    <AltText text={alt} phone={phone} />
  </figure>;
}
