import { describe, expect, test } from 'bun:test';
import {clearOf, clipArea, defaultCorner, inlineClip, insetWithin, intersect, nearestCorner, shownFraction, stayInline, embedFramePace } from '../src/lib/embed-geometry';

const vp = { width: 400, height: 800 };

describe('mini-player idle frame budget', () => {
  test('static or hidden players do not schedule perpetual animation frames', () => {
    expect(embedFramePace(1000, 1300, false)).toBe('active');
    expect(embedFramePace(1300, 1300, false)).toBe('idle');
    expect(embedFramePace(2000, 1300, false)).toBe('idle');
    expect(embedFramePace(1000, 1300, true)).toBe('hidden');
  });
});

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

  test('what clips a post is the overlap of every box around it', () => {
    expect(intersect({ top: 0, left: 0, width: 400, height: 800 }, { top: 100, left: 50, width: 500, height: 200 })).toEqual({ top: 100, left: 50, width: 350, height: 200 });
    expect(intersect({ top: 0, left: 0, width: 10, height: 10 }, { top: 50, left: 50, width: 10, height: 10 })).toEqual({ top: 50, left: 50, width: 0, height: 0 });
  });

  test('the dock moves clear of the Compose button and the floating video, never onto them', () => {
    const fab = { top: 640, left: 324, width: 56, height: 56 };
    const docked = { top: 560, left: 140, width: 248, height: 177 };
    // From the bottom right it goes up past the button, keeping the gap.
    expect(clearOf(docked, 'br', [fab], 12)).toEqual({ ...docked, top: 640 - 12 - 177 });
    // Nothing in its way: it stays.
    expect(clearOf({ ...docked, left: 12 }, 'bl', [fab], 12)).toEqual({ ...docked, left: 12 });
    // Stacked things are all cleared, in turn.
    const pip = { top: 400, left: 200, width: 188, height: 106 };
    expect(clearOf(docked, 'br', [fab, pip], 12).top).toBe(400 - 12 - 177);
    // From a top corner it goes down past them.
    expect(clearOf({ ...docked, top: 100 }, 'tr', [{ top: 90, left: 200, width: 188, height: 106 }], 12).top).toBe(90 + 106 + 12);
    // Hidden things (no size) don't count.
    expect(clearOf(docked, 'br', [{ top: 600, left: 200, width: 0, height: 0 }], 12)).toEqual(docked);
  });

  test("over its post: the post's own corners stay round, a bar's edge stays straight, Compose stays on top", () => {
    const slot = { top: 100, left: 20, width: 360, height: 200 };
    const none = { top: 0, right: 0, bottom: 0, left: 0 };
    expect(inlineClip(slot, none, 18, [])).toBe('path(evenodd, "M18 0H342A18 18 0 0 1 360 18V182A18 18 0 0 1 342 200H18A18 18 0 0 1 0 182V18A18 18 0 0 1 18 0Z")');
    // Cut by the navbar at the top: square there, round below.
    expect(inlineClip(slot, { ...none, top: 40 }, 18, [])).toBe('path(evenodd, "M0 40H360V182A18 18 0 0 1 342 200H18A18 18 0 0 1 0 182V40Z")');
    // The Compose button over its corner is a round hole; a hole reaching past the post is cut to it, square.
    const fab = { box: { top: 260, left: 330, width: 56, height: 56 }, radius: 28 };
    const clip = inlineClip(slot, none, 18, [fab, { box: { top: 280, left: 0, width: 400, height: 40 }, radius: 8 }]);
    expect(clip).toContain('M0 180H360V200H0V180Z');
    expect(clip.match(/M/g)?.length).toBe(3);
    // Nothing shows: clip everything.
    expect(inlineClip(slot, { ...none, top: 200 }, 18, [])).toBe('inset(50%)');
  });
});
