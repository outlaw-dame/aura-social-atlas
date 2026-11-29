import { describe, expect, test } from 'bun:test';
import { clipArea, defaultCorner, insetWithin, nearestCorner, shownFraction, stayInline } from '../src/lib/embed-geometry';

const vp = { width: 400, height: 800 };

describe('Where the playing service player belongs', () => {
  test("the page's own scrolling box, less the space kept for its bars, inside the viewport", () => {
    expect(clipArea({ top: 0, left: 0, width: 400, height: 800 }, { top: 100, bottom: 84 }, vp)).toEqual({ top: 100, left: 0, width: 400, height: 616 });
    // Desktop: the window scrolls.
    expect(clipArea(null, { top: 0, bottom: 0 }, vp)).toEqual({ top: 0, left: 0, width: 400, height: 800 });
    // A box larger than the screen is cut to it.
    expect(clipArea({ top: -50, left: -10, width: 500, height: 1000 }, { top: 0, bottom: 0 }, vp)).toEqual({ top: 0, left: 0, width: 400, height: 800 });
  });

  test('how much of the post shows, and what to cut off over the bars', () => {
    const area = { top: 100, left: 0, width: 400, height: 616 };
    expect(shownFraction({ top: 200, left: 20, width: 360, height: 200 }, area)).toBe(1);
    expect(shownFraction({ top: 50, left: 20, width: 360, height: 200 }, area)).toBe(0.75);
    expect(shownFraction({ top: 900, left: 20, width: 360, height: 200 }, area)).toBe(0);
    expect(shownFraction({ top: 0, left: 0, width: 0, height: 0 }, area)).toBe(0);
    expect(insetWithin({ top: 50, left: 20, width: 360, height: 200 }, area)).toEqual({ top: 50, left: 0, bottom: 0, right: 0 });
    expect(insetWithin({ top: 650, left: 20, width: 360, height: 200 }, area)).toEqual({ top: 0, left: 0, bottom: 134, right: 0 });
  });

  test("it doesn't flicker between its post and the dock while half on screen", () => {
    expect(stayInline(true, 0.3)).toBe(true);
    expect(stayInline(true, 0.2)).toBe(false);
    expect(stayInline(false, 0.4)).toBe(false);
    expect(stayInline(false, 0.6)).toBe(true);
  });

  test('docks clear of Compose on tab-bar phones; drags snap to the nearest corner', () => {
    expect(defaultCorner(true)).toBe('bl');
    expect(defaultCorner(false)).toBe('br');
    expect(nearestCorner(380, 780, vp)).toBe('br');
    expect(nearestCorner(10, 10, vp)).toBe('tl');
  });
});
