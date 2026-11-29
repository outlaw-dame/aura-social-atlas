/**
 * Where the playing service player (EmbedStage) belongs from moment to moment, as plain geometry so it can be tested.
 * Rects are viewport (client) coordinates, as getBoundingClientRect gives them.
 */
export type Box = { top: number; left: number; width: number; height: number };
export type Corner = 'br' | 'bl' | 'tr' | 'tl';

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
