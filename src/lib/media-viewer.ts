import type { ViewerItem } from './post-media';

/**
 * The media viewer: a post's images on their own, full screen, over everything (PhotoSwipe 5, MIT, loaded on first
 * use). Swipe or use the arrow keys between them; pinch, double-tap, click or scroll to zoom; swipe down, tap ✕ or
 * press Esc to close. Each image's description (alt text) shows under it, and the original can be opened.
 *
 * It sits on <body> above the phone app and the site, so it keeps the page's gestures and dialogs out of its way:
 * touches and wheel turns stop at it (Framework7's swipe-back and side-panel swipe, a dialog's scroll lock and
 * "click outside to close"), Esc closes the viewer, not a dialog under it, and focus stays in the viewer. Images load without sending the page
 * address (as the posts' own images do).
 */
type Slide = { src: string; width: number; height: number; alt: string; msrc?: string; element?: HTMLElement; unsized: boolean };

/** Pure geometry correction for an image that may have finished preloading
 * before PhotoSwipe attached it to its active slide. */
export function reconcileMediaDimensions(
  slide: Pick<Slide, 'unsized' | 'width' | 'height'>,
  image: { complete: boolean; naturalWidth: number; naturalHeight: number },
): boolean {
  if (!slide.unsized || !image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) return false;
  slide.unsized = false;
  slide.width = image.naturalWidth;
  slide.height = image.naturalHeight;
  return true;
}

let open = false;

/** Guess a shape until the image says (servers usually do): the preview's, else 4:3. Fixed once it loads. */
function guess(thumb: HTMLImageElement | null): { width: number; height: number } {
  if (thumb && thumb.naturalWidth > 0 && thumb.naturalHeight > 0) return { width: 1600, height: Math.round((1600 * thumb.naturalHeight) / thumb.naturalWidth) };
  return { width: 1600, height: 1200 };
}

/** A local, network-free placeholder. PhotoSwipe creates a separate <img>
 * for msrc; passing the thumbnail URL here can leak Atlas's origin because
 * the placeholder sets its src before our contentLoadImage hook runs. */
const LOCAL_PLACEHOLDER = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22/%3E';

const ICON_OPEN = '<svg aria-hidden="true" class="pswp__icn" viewBox="0 0 32 32" width="32" height="32"><path d="M13 9h-3a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3M17 8h7v7M24 8 14 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export async function openMediaViewer(items: ViewerItem[], index: number, from?: HTMLImageElement | null): Promise<void> {
  if (open || !items.length || typeof window === 'undefined') return;
  open = true;
  try {
    const [{ default: PhotoSwipe }] = await Promise.all([import('photoswipe'), import('photoswipe/style.css')]);
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const at = Math.max(0, Math.min(index, items.length - 1));
    // The picture tapped, when it has loaded: the viewer grows out of it and shows it while the full one loads.
    const thumb = from && from.complete && from.naturalWidth > 0 ? from : null;
    const slides: Slide[] = items.map((m, i) => {
      const sized = !!(m.w && m.h);
      const own = i === at ? thumb : null;
      return {
        src: m.url, alt: m.alt ?? '', unsized: !sized, msrc: LOCAL_PLACEHOLDER,
        ...(sized ? { width: m.w!, height: m.h! } : guess(own)),
        ...(own ? { element: own } : {}),
      };
    });
    const pswp = new PhotoSwipe({
      dataSource: slides,
      index: at,
      mainClass: 'atlas-pswp',
      bgOpacity: 1,
      loop: false,
      showHideAnimationType: reduce ? 'none' : thumb ? 'zoom' : 'fade',
      showAnimationDuration: reduce ? 0 : 300,
      hideAnimationDuration: reduce ? 0 : 260,
      zoomAnimationDuration: reduce ? 0 : 260,
      trapFocus: true,
      returnFocus: true,
      preload: [1, 1],
      closeTitle: 'Close',
      zoomTitle: 'Zoom',
      arrowPrevTitle: 'Previous image',
      arrowNextTitle: 'Next image',
      indexIndicatorSep: ' of ',
      errorMsg: 'This image couldn’t be loaded.',
    });

    // Fetch images without the page's address, as the post's own images do.
    pswp.on('contentLoadImage', ({ content }) => {
      const img = content.element as HTMLImageElement | undefined;
      if (img) { img.referrerPolicy = 'no-referrer'; img.decoding = 'async'; }
    });
    // Preloaded images can complete while off-slide. PhotoSwipe does not
    // emit loadComplete for some already-preloaded content once it attaches
    // to a slide, so reconcile dimensions on append/activate too. Do not
    // recursively refresh from inside the current lifecycle event.
    let destroyed = false;
    const reconcile = (content: { data: unknown; element?: HTMLElement; index: number; slide?: unknown }, isError = false) => {
      const d = content.data as Slide;
      const img = content.element as HTMLImageElement | undefined;
      if (isError || !d || !img || !reconcileMediaDimensions(d, img)) return;
      if (content.slide) queueMicrotask(() => {
        if (!destroyed) pswp.refreshSlideContent(content.index);
      });
    };
    pswp.on('loadComplete', ({ content, isError }) => reconcile(content, isError));
    pswp.on('contentAppend', ({ content }) => reconcile(content));
    pswp.on('contentActivate', ({ content }) => reconcile(content));

    pswp.on('uiRegister', () => {
      pswp.ui?.registerElement({
        name: 'open-original', order: 8, isButton: true, tagName: 'a', title: 'Open the original image', ariaLabel: 'Open the original image', html: ICON_OPEN,
        onInit: (el, p) => {
          const a = el as HTMLAnchorElement;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          const set = () => { a.href = (p.currSlide?.data as unknown as Slide | undefined)?.src ?? ''; };
          p.on('change', set);
          set();
        },
      });
      pswp.ui?.registerElement({
        name: 'alt', order: 9, isButton: false, appendTo: 'root',
        onInit: (el, p) => {
          el.className = 'pswp__alt';
          const set = () => {
            const alt = ((p.currSlide?.data as unknown as Slide | undefined)?.alt ?? '').trim();
            el.replaceChildren();
            el.hidden = !alt;
            if (!alt) return;
            const badge = document.createElement('span');
            badge.className = 'pswp__alt-badge';
            badge.textContent = 'ALT';
            const text = document.createElement('p');
            text.textContent = alt;
            el.append(badge, text);
          };
          p.on('change', set);
          set();
        },
      });
    });

    // Keep the page's own gestures and dialogs out of the viewer's way (see above).
    const stop = (e: Event) => e.stopPropagation();
    const GESTURES = ['pointerdown', 'mousedown', 'touchstart', 'touchmove', 'wheel'] as const;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); pswp.close(); } };
    // A desktop dialog under the viewer traps focus in itself (Radix: focusin on the document, focusout on the dialog)
    // and would pull it back from the viewer's controls. While the viewer is open, focus moving into it never reaches
    // the dialog's trap; the viewer traps it instead, and gives it back to the picture on close.
    const inViewer = (n: EventTarget | null) => n instanceof Node && !!pswp.element?.contains(n);
    const onFocusIn = (e: FocusEvent) => { if (inViewer(e.target)) e.stopPropagation(); };
    const onFocusOut = (e: FocusEvent) => { if (inViewer(e.relatedTarget)) e.stopPropagation(); };
    pswp.on('bindEvents', () => { for (const t of GESTURES) pswp.element?.addEventListener(t, stop, { passive: true }); });
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('focusout', onFocusOut, true);
    pswp.on('destroy', () => {
      destroyed = true;
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('focusout', onFocusOut, true);
      for (const t of GESTURES) pswp.element?.removeEventListener(t, stop);
      open = false;
    });
    pswp.init();
  } catch (e) {
    open = false;
    // The viewer couldn't load (offline, an old cached page): open the image itself instead.
    const m = items[Math.max(0, Math.min(index, items.length - 1))];
    if (m) window.open(m.url, '_blank', 'noopener,noreferrer');
    console.warn('Media viewer unavailable');
  }
}
