/** Shared, browser-safe media classifier for Bonfire's Mastodon-compatible
 * attachments. Prefer explicit type; use a URL filename ONLY for otherwise
 * unknown attachments. Never infer "video" from a title, query parameter,
 * account domain or arbitrary opaque CDN URL. */
import { isPublicHttpsUrl } from './article-author';

export type RemoteMediaShape = {
  type?: string | null;
  url?: string | null;
  remote_url?: string | null;
};

const VIDEO_FILE = /\.(?:mp4|m4v|webm|mov|ogv|m3u8)$/i;

export function playableAttachmentUrl(media: RemoteMediaShape): string | undefined {
  const url = isPublicHttpsUrl(media.url) ? media.url :
    isPublicHttpsUrl(media.remote_url) ? media.remote_url : undefined;
  if (!url) return undefined;
  if (media.type === 'video' || media.type === 'gifv') return url;
  if (media.type !== 'unknown' && media.type != null) return undefined;
  return VIDEO_FILE.test(new URL(url).pathname) ? url : undefined;
}
