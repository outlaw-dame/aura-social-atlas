/**
 * Where the playing service player (EmbedStage) belongs from moment to moment, as plain geometry so it can be tested.
 * Rects are viewport (client) coordinates, as getBoundingClientRect gives them.
 */
export type Box = { top: number; left: number; width: number; height: number };
export type Corner = 'br' | 'bl' | 'tr' | 'tl';

/** Active scroll/transition animation may be sampled per frame. A static
 * playing embed must not do full layout/hit testing 60 times a second. */
export function embedFramePace(now: number, movingUntil: number, hidden: boolean): 'hidden' | 'active' | 'idle' {
  return hidden ? 'hidden' : now < movingUntil ? 'active' : 'idle';
}


/**
 * The part of the screen a post's slot may be drawn in: its scrolling box (Framework7's .page-content, or the window)
 * less the padding that box keeps clear for bars drawn over it (the navbar above, the tab bar and mini player below),
 * and never outside the viewport.
 */
export function clipArea(root: Box | null, pad: { top: number; bottom: number }, viewport: { width: number; height: number }): Box {
  const top = Math.max(0, (root?.top ?? 0) + pad.top);
  const bottom = Math.min(viewport.height, (root ? root.top + root.height : viewport.height) - pad.bottom);
  const left = Math.max(0, root?.left ?? 0);
  const right = Math.min(viewport.width, root ? root.left + root.width : viewport.width);
  return { top, left, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** How much of the slot shows inside the area, 0–1. */
export function shownFraction(slot: Box, area: Box): number {
  if (slot.width <= 0 || slot.height <= 0) return 0;
  const w = Math.min(slot.left + slot.width, area.left + area.width) - Math.max(slot.left, area.left);
  const h = Math.min(slot.top + slot.height, area.top + area.height) - Math.max(slot.top, area.top);
  return w > 0 && h > 0 ? (w * h) / (slot.width * slot.height) : 0;
}

/**
 * Inline (over its post) or docked, with hysteresis so a player half on screen doesn't flicker between the two while
 * the reader scrolls: it docks once less than a quarter of it shows, and returns once more than half does.
 */
export function stayInline(wasInline: boolean, fraction: number): boolean {
  return wasInline ? fraction >= 0.25 : fraction >= 0.5;
}

/** The slot's visible part as CSS inset() lengths, for clip-path, so the player never draws over the bars. */
export function insetWithin(slot: Box, area: Box): { top: number; right: number; bottom: number; left: number } {
  return {
    top: Math.max(0, area.top - slot.top),
    left: Math.max(0, area.left - slot.left),
    bottom: Math.max(0, slot.top + slot.height - (area.top + area.height)),
    right: Math.max(0, slot.left + slot.width - (area.left + area.width)),
  };
}

/** Where a dock starts: bottom left on tab-bar phones, where it doesn't cover the Compose button; else bottom right. */
export const defaultCorner = (tabBar: boolean): Corner => (tabBar ? 'bl' : 'br');

/** The corner nearest a point, as picture-in-picture snaps on iOS. */
export const nearestCorner = (x: number, y: number, viewport: { width: number; height: number }): Corner =>
  `${y > viewport.height / 2 ? 'b' : 't'}${x > viewport.width / 2 ? 'r' : 'l'}` as Corner;

/** The overlap of two boxes (empty, not negative, when they don't meet). */
export function intersect(a: Box, b: Box): Box {
  const top = Math.max(a.top, b.top), left = Math.max(a.left, b.left);
  const bottom = Math.min(a.top + a.height, b.top + b.height), right = Math.min(a.left + a.width, b.left + b.width);
  return { top, left, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

const meets = (a: Box, b: Box, gap: number) =>
  a.left < b.left + b.width + gap && b.left < a.left + a.width + gap && a.top < b.top + b.height + gap && b.top < a.top + a.height + gap;

/**
 * Move a docked player clear of what it would cover in its corner (the Compose and assistant buttons, the floating
 * video): up past them from a bottom corner, down past them from a top one, keeping `gap` between.
 */
export function clearOf(box: Box, corner: Corner, obstacles: Box[], gap: number): Box {
  let b = box;
  const bottom = corner.startsWith('b');
  for (let pass = 0; pass <= obstacles.length; pass++) {
    const hit = obstacles.find(o => o.width > 0 && o.height > 0 && meets(b, o, gap));
    if (!hit) break;
    b = { ...b, top: bottom ? hit.top - gap - b.height : hit.top + hit.height + gap };
  }
  return b;
}

/** A rectangle with each corner rounded or not, as SVG path data (clockwise), rounded to whole pixels. */
function roundedRect(b: Box, r: [number, number, number, number]): string {
  const x = Math.round(b.left), y = Math.round(b.top), w = Math.round(b.width), h = Math.round(b.height);
  // Radii too large for the box shrink together, as CSS border-radius does.
  const [r0, r1, r2, r3] = r.map(v => Math.max(0, v));
  const f = Math.min(1, w / (r0 + r1 || 1), w / (r3 + r2 || 1), h / (r0 + r3 || 1), h / (r1 + r2 || 1));
  const [tl, tr, br, bl] = [r0, r1, r2, r3].map(v => Math.round(v * f));
  return `M${x + tl} ${y}H${x + w - tr}${tr ? `A${tr} ${tr} 0 0 1 ${x + w} ${y + tr}` : ''}V${y + h - br}${br ? `A${br} ${br} 0 0 1 ${x + w - br} ${y + h}` : ''}`
    + `H${x + bl}${bl ? `A${bl} ${bl} 0 0 1 ${x} ${y + h - bl}` : ''}V${y + tl}${tl ? `A${tl} ${tl} 0 0 1 ${x + tl} ${y}` : ''}Z`;
}

/**
 * The clip for a player drawn over its post: the part of the post that shows (its own rounded corners kept, straight
 * where a bar cuts it), with holes where the page's own floating controls (Compose, the new-posts pill) sit over it,
 * so they stay on top as they do over any post. Coordinates are relative to the post's box.
 */
export function inlineClip(slot: Box, inset: { top: number; right: number; bottom: number; left: number }, radius: number, holes: { box: Box; radius: number }[]): string {
  const shown: Box = { top: inset.top, left: inset.left, width: slot.width - inset.left - inset.right, height: slot.height - inset.top - inset.bottom };
  if (shown.width <= 0 || shown.height <= 0) return 'inset(50%)';
  const corner = (a: number, b: number) => (a === 0 && b === 0 ? radius : 0);
  let d = roundedRect(shown, [corner(inset.top, inset.left), corner(inset.top, inset.right), corner(inset.bottom, inset.right), corner(inset.bottom, inset.left)]);
  for (const h of holes) {
    // A hole reaching outside the shown part is cut to it (under the even-odd rule, a part outside would show).
    const whole = { top: h.box.top - slot.top, left: h.box.left - slot.left, width: h.box.width, height: h.box.height };
    const rel = intersect(whole, shown);
    if (rel.width <= 0 || rel.height <= 0) continue;
    // Corners the cut runs through are square; the others keep the control's rounding.
    const top = rel.top === whole.top, left = rel.left === whole.left;
    const bottom = rel.top + rel.height === whole.top + whole.height, right = rel.left + rel.width === whole.left + whole.width;
    const r = (a: boolean, b: boolean) => (a && b ? h.radius : 0);
    d += roundedRect(rel, [r(top, left), r(top, right), r(bottom, right), r(bottom, left)]);
  }
  return `path(evenodd, "${d}")`;
}
