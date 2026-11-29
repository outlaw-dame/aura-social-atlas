/**
 * A post's images, for the media viewer (MediaViewer.ts): every image it carries, at full size, with its shape and
 * description. Posts read from Fedizen's API list them all (fedizen-feed: `media`); others carry one preview image.
 */
export type PostMedia = {
  /** The full image. */
  url: string;
  /** A smaller copy, shown in the post and while the full one loads. */
  preview?: string;
  /** Its width and height, when the server said. */
  w?: number;
  h?: number;
  /** Which of the post's descriptions (`alt`, in attachment order) is this image's, so a translated post's is used. */
  altIndex?: number;
  /** Where to keep in view when the image is cropped (Mastodon's focal point), as CSS object-position. */
  focus?: string;
};
/** A sound attached to a post (Mastodon's `audio`): played in the post with the browser's own controls. */
export type PostAudio = { url: string; cover?: string; duration?: number; altIndex?: number };

export type ViewerItem = { url: string; preview?: string; w?: number; h?: number; alt?: string; focus?: string };

type HasMedia = { media?: PostMedia[]; image?: string; imageSize?: { w: number; h: number }; alt?: string[]; video?: unknown; /** Which of `alt` describes the preview image (null: none does), when the reader knew. */ imageAltIndex?: number | null };

/** An https address, or one of Atlas's own (a path on this site). */
const https = (u: unknown): u is string => typeof u === 'string' && (/^https:\/\//i.test(u) || /^\/(?![/\\])/.test(u));

/** What the viewer shows for a post, first image first. A post with only a preview image shows that. */
export function viewerItems(p: HasMedia): ViewerItem[] {
  const items: ViewerItem[] = (p.media ?? []).filter(m => https(m.url)).map(m => ({
    url: m.url, ...(https(m.preview) ? { preview: m.preview } : {}), ...(m.w && m.h ? { w: m.w, h: m.h } : {}), ...(m.focus && /^\d{1,3}(\.\d+)?% \d{1,3}(\.\d+)?%$/.test(m.focus) ? { focus: m.focus } : {}),
    ...(m.altIndex !== undefined && p.alt?.[m.altIndex]?.trim() ? { alt: p.alt[m.altIndex].trim() } : {}),
  }));
  if (items.length || !https(p.image)) return items;
  // One preview image: its own description when the reader recorded which it is; otherwise the post's only one, if it
  // has just one and no video to own it.
  const alt = (p.imageAltIndex === null ? undefined
    : p.imageAltIndex !== undefined ? p.alt?.[p.imageAltIndex]
    : p.alt?.length === 1 && !p.video ? p.alt[0] : undefined)?.trim() || undefined;
  return [{ url: p.image, preview: p.image, ...(p.imageSize ? { w: p.imageSize.w, h: p.imageSize.h } : {}), ...(alt ? { alt } : {}) }];
}

/** Mastodon's focal point (x and y from -1 to 1, up positive) as CSS object-position, or nothing when it isn't one. */
export function focusOf(meta: unknown): string | undefined {
  const f = (meta as { focus?: { x?: unknown; y?: unknown } } | null | undefined)?.focus;
  const x = Number(f?.x), y = Number(f?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1 || Math.abs(y) > 1 || (x === 0 && y === 0)) return undefined;
  const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
  return `${pct((x + 1) / 2)} ${pct((1 - y) / 2)}`;
}
