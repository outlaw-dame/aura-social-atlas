import { activityPubImageUrl, isPublicHttpsUrl, normalizeHost, type FediAuthor } from './article-author';
import { cleanText } from './fedi-profile';
import { durationSeconds } from './podcast-episode';

/**
 * A video Atlas can play itself (and float in the mini player): a PeerTube Video read from its own ActivityPub
 * record, a video attached to a post, or a video podcast episode. PeerTube's embed is the fallback when it offers
 * no file Atlas can play (a live stream without HLS support in the browser, restricted files…).
 */
export type FediVideo = {
  /** The video's page (its ActivityPub id or the post). */
  url: string;
  title?: string;
  poster?: string;
  /** Progressive files, best first (mp4/webm). */
  sources: { src: string; type?: string; height?: number }[];
  /** HLS master playlist (PeerTube's streaming playlist). */
  hls?: string;
  /** PeerTube's own player, on the video's own server. */
  embed?: string;
  duration?: number;
  /** Width ÷ height, for the frame before the video loads. */
  aspect?: number;
  live?: boolean;
  /** An animated GIF that Mastodon (or Bonfire) transcoded to video ("gifv"): plays inline, muted and looping. */
  gif?: true;
  /** The channel (PeerTube) or account it's from, verified by the caller. */
  creator?: FediAuthor;
};

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v]);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

const PLAYABLE = /^(video\/(mp4|webm|ogg)|audio\/mp4)$/i;
const HLS = /^application\/(x-mpegurl|vnd\.apple\.mpegurl)$/i;

/** PeerTube watch/embed URLs: /w/:shortUUID, /videos/watch/:uuid, /videos/embed/:id (also /w/p/ playlists aren't videos). */
const PEERTUBE_PATH = /^\/(?:w\/(?!p\/)([A-Za-z0-9_-]{8,64})|videos\/(?:watch|embed)\/([A-Za-z0-9_-]{8,64}))\/?$/;
export function peertubeVideoId(url: string): { host: string; id: string } | null {
  if (!isPublicHttpsUrl(url)) return null;
  const u = new URL(url);
  const m = PEERTUBE_PATH.exec(u.pathname);
  return m ? { host: normalizeHost(u.hostname), id: (m[1] ?? m[2])! } : null;
}
/** An embed link resolves through its watch page, which serves the Video's ActivityPub record. */
export function watchUrlFor(url: string): string {
  const p = peertubeVideoId(url);
  return p && /\/videos\/embed\//.test(new URL(url).pathname) ? `https://${p.host}/videos/watch/${p.id}` : url;
}
/** PeerTube explicitly omits embedUrl when the creator restricts embeds.
 * NEVER derive a guessed player URL from the public watch page. */
export function embedFor(videoId: string, embed?: string): string | undefined {
  if (!isPublicHttpsUrl(videoId) || !isPublicHttpsUrl(embed)) return undefined;
  const host = normalizeHost(new URL(videoId).hostname);
  const u = new URL(embed);
  return normalizeHost(u.hostname) === host && /^\/videos\/embed\/[A-Za-z0-9_-]{8,64}\/?$/.test(u.pathname)
    ? `https://${u.host}${u.pathname}` : undefined;
}

/** Loops uses a public /v/{shortcode} watch page and a creator-opt-in
 * /embed/{shortcode} player. Only construct it for a proven same-origin
 * ActivityPub Note with an explicit video Document, not a random URL. */
export function loopsEmbedFor(objectId: string, watchPage: string): string | undefined {
  if (!isPublicHttpsUrl(objectId) || !isPublicHttpsUrl(watchPage)) return undefined;
  const actorHost = normalizeHost(new URL(objectId).hostname);
  const watch = new URL(watchPage);
  if (normalizeHost(watch.hostname) !== actorHost || watch.search || watch.hash) return undefined;
  const match = /^\/v\/([A-Za-z0-9_-]{3,64})\/?$/.exec(watch.pathname);
  return match ? `${watch.origin}/embed/${match[1]}` : undefined;
}

/** Loops (and compatible instances) federate playable videos as a PUBLIC
 * Note with a Document attachment, not a PeerTube-style Video object.
 * This only parses explicit, browser-supported video MIME types. The caller
 * must separately establish the Note's public visibility and authorship.
 */
export function videoFromNote(obj: unknown): FediVideo | null {
  if (!isObj(obj) || !list(obj.type).includes('Note') || !isPublicHttpsUrl(str(obj.id))) return null;
  const objectId = str(obj.id)!;
  const streams = list(obj.attachment).filter(isObj).slice(0, 16);
  const sources: FediVideo['sources'] = [];
  let hls: string | undefined;
  let ratio: number | undefined;
  for (const doc of streams) {
    if (!list(doc.type).some(t => t === 'Document' || t === 'Video')) continue;
    const raw = doc.url;
    const link = isObj(raw) ? (str(raw.href) ?? str(raw.url)) : str(raw);
    const mediaType = (str(doc.mediaType) ?? (isObj(raw) ? str(raw.mediaType) : undefined) ?? '').toLowerCase();
    if (!isPublicHttpsUrl(link)) continue;
    const w = num(doc.width), h = num(doc.height);
    if (!ratio && w && h && w / h >= 0.2 && w / h <= 5) ratio = w / h;
    if (HLS.test(mediaType)) { hls ??= link; continue; }
    if (PLAYABLE.test(mediaType) && mediaType !== 'audio/mp4' && !sources.some(s => s.src === link))
      sources.push({ src: link, type: mediaType });
    if (sources.length >= 4) break;
  }
  if (!sources.length && !hls) return null;
  const watch = str(obj.url);
  const page = watch && isPublicHttpsUrl(watch) ? watch : objectId;
  const title = cleanText(str(obj.name) ?? '', 200) || undefined;
  return {
    url: page, title, sources, hls,
    poster: activityPubImageUrl(obj.preview) ?? activityPubImageUrl(obj.icon) ?? activityPubImageUrl(obj.image),
    embed: loopsEmbedFor(objectId, page),
    duration: durationSeconds(obj.duration),
    ...(ratio ? { aspect: ratio } : {}),
  };
}

/** PeerTube Video (or any ActivityStreams Video with playable url links) → playable video. */
export function videoFromObject(obj: unknown, creator?: FediAuthor): FediVideo | null {
  if (!isObj(obj) || !list(obj.type).includes('Video')) return null;
  const id = str(obj.id);
  if (!isPublicHttpsUrl(id)) return null;
  const links = list(obj.url).filter(isObj);
  const sources: FediVideo['sources'] = [];
  let hls: string | undefined;
  const take = (l: Json) => {
    const href = str(l.href), type = str(l.mediaType) ?? '';
    if (!isPublicHttpsUrl(href)) return;
    if (HLS.test(type)) { hls ??= href; return; }
    // PeerTube 7+ can split a video's audio and picture into separate streams and marks each with
    // ffprobe_codec_type; a file carrying one of them plays silent or blank on its own, so only HLS can join them.
    const split = list(l.attachment).some(a => isObj(a) && str(a.name) === 'ffprobe_codec_type');
    if (PLAYABLE.test(type) && !split)
      sources.push({ src: href, type: type.toLowerCase(), height: num(l.height) });
  };
  for (const l of links) { take(l); if (HLS.test(str(l.mediaType) ?? '')) for (const t of list(l.tag).filter(isObj)) take(t); }
  // Best first, but no larger than 1080p for an inline player.
  sources.sort((a, b) => score(b.height) - score(a.height));
  const html = links.find(l => /^text\/html$/i.test(str(l.mediaType) ?? '') && isPublicHttpsUrl(str(l.href)));
  const icons = list(obj.icon).filter(isObj)
    .map(i => ({ image: i, url: activityPubImageUrl(i) }))
    .filter(i => !!i.url)
    .sort((a, b) => (num((b.image as Json).width) ?? 0) - (num((a.image as Json).width) ?? 0));
  const poster = icons[0];
  const embed = embedFor(id, str(obj.embedUrl)); // no opt-in URL = no iframe
  if (!sources.length && !hls && !embed) return null;
  const pw = poster && num((poster.image as Json).width);
  const ph = poster && num((poster.image as Json).height);
  const aspect = num(obj.aspectRatio) ?? (pw && ph ? pw / ph : undefined);
  const title = cleanText(str(obj.name) ?? '', 200) || undefined;
  return {
    url: str(html?.href) ?? id, title, poster: poster?.url, sources: sources.slice(0, 4), hls, embed,
    duration: durationSeconds(obj.duration), aspect: aspect && aspect > 0.2 && aspect < 5 ? aspect : undefined,
    live: obj.isLiveBroadcast === true || undefined, creator,
  };
}
const score = (h?: number) => (h == null ? 0 : h <= 1080 ? h : 1080 - (h - 1080));

/** A video attached to a Mastodon-API status (Bonfire maps a federated PeerTube Video to one). */
/** A video file by its name: what an attachment Fedizen couldn't type is, when its address says so. */
const VIDEO_FILE = /\.(mp4|m4v|webm|mov|ogv|m3u8)$/i;
const isVideoFile = (u: string) => { try { return VIDEO_FILE.test(new URL(u).pathname); } catch { return false; } };

export function videoFromAttachment(a: { type?: string | null; url?: string | null; preview_url?: string | null; remote_url?: string | null; meta?: unknown; description?: string | null }, pageUrl: string): FediVideo | null {
  const src = isPublicHttpsUrl(a.url) ? a.url : isPublicHttpsUrl(a.remote_url) ? a.remote_url : undefined;
  if (!src) return null;
  // Bonfire types an attachment from its MIME type and calls it "unknown" without one
  // (bonfire_api_graphql mastodon_compat/mappers/media_attachment.ex, categorize_media_type): Loops videos reach
  // Fedizen that way, and Fedizen's own page can't preview them either. Such an attachment is played when its file
  // is a video by name (.mp4 and the like); otherwise only attachments typed video or gifv are.
  const typed = a.type === 'video' || a.type === 'gifv';
  if (!typed && !((a.type === 'unknown' || !a.type) && isVideoFile(src))) return null;
  const meta = isObj(a.meta) ? a.meta : {};
  const original = isObj(meta.original) ? meta.original : {};
  const w = num(original.width), h = num(original.height);
  const isHls = /\.m3u8(\?|$)/i.test(src);
  return {
    url: pageUrl, title: cleanText(a.description ?? '', 200) || undefined, poster: isPublicHttpsUrl(a.preview_url) ? a.preview_url : undefined,
    sources: isHls ? [] : [{ src }], hls: isHls ? src : undefined,
    duration: durationSeconds(meta.duration), aspect: w && h ? w / h : undefined,
    ...(a.type === 'gifv' && !isHls ? { gif: true as const } : {}),
  };
}

/** A podcast episode whose enclosure is a video (Podcasting 2.0 allows it; Castopod itself takes only mp3/m4a). */
export function episodeVideo(obj: unknown, podcast: FediAuthor): FediVideo | null {
  if (!isObj(obj) || !list(obj.type).includes('PodcastEpisode') || !isPublicHttpsUrl(str(obj.id))) return null;
  const media = [...list(obj.audio), ...list(obj.video), ...list(obj.attachment)].filter(isObj);
  for (const m of media) {
    for (const l of [m, ...list(m.url).filter(isObj)]) {
      const type = (str(l.mediaType) ?? '').toLowerCase(), href = str(l.href) ?? str(l.url);
      if (/^video\/(mp4|webm|ogg)$/.test(type) && isPublicHttpsUrl(href)) {
        const image = list(obj.image).filter(isObj).map(i => str(i.url)).find(u => isPublicHttpsUrl(u));
        return { url: str(obj.id)!, title: cleanText(str(m.name) ?? str(obj.name) ?? '', 200) || undefined, poster: image, sources: [{ src: href, type }], duration: durationSeconds(m.duration ?? obj.duration), creator: podcast };
      }
    }
  }
  return null;
}
