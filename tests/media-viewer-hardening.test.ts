import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { reconcileMediaDimensions } from '../src/lib/media-viewer';

describe('PhotoSwipe loaded-image dimensions and privacy', () => {
  test('corrects guessed size for a cached image already preloaded off-slide', () => {
    const slide = { unsized: true, width: 1600, height: 1200 };
    expect(reconcileMediaDimensions(slide, {
      complete: true, naturalWidth: 320, naturalHeight: 2400,
    })).toBe(true);
    expect(slide).toEqual({ unsized: false, width: 320, height: 2400 });
    expect(reconcileMediaDimensions(slide, {
      complete: true, naturalWidth: 9999, naturalHeight: 1,
    })).toBe(false);
    expect(slide.width).toBe(320);
  });
  test('never substitutes a zero-size, incomplete or already-known image', () => {
    const unknown = () => ({ unsized: true, width: 1600, height: 1200 });
    expect(reconcileMediaDimensions(unknown(), { complete: false, naturalWidth: 300, naturalHeight: 200 })).toBe(false);
    expect(reconcileMediaDimensions(unknown(), { complete: true, naturalWidth: 0, naturalHeight: 200 })).toBe(false);
    expect(reconcileMediaDimensions({ unsized: false, width: 500, height: 300 },
      { complete: true, naturalWidth: 123, naturalHeight: 432 })).toBe(false);
  });
  test('every placeholder is a local data URL; full images keep no-referrer and the preload budget is bounded', () => {
    const src = readFileSync('src/lib/media-viewer.ts', 'utf8');
    expect(src).toContain('msrc: LOCAL_PLACEHOLDER');
    expect(src).not.toContain('msrc: own.currentSrc || own.src');
    expect(src).toContain("img.referrerPolicy = 'no-referrer'");
    expect(src).toContain('preload: [1, 1]');
    expect(src).toContain("pswp.on('contentActivate'");
    expect(src).toContain("pswp.on('contentAppend'");
    expect(src).toContain("pswp.on('loadComplete'");
    expect(src).not.toContain("console.warn('Media viewer unavailable', e)");
  });
  test('viewer root accepts pointer gestures even when an enclosing Radix dialog locks body', () => {
    const css = readFileSync('src/styles.css', 'utf8');
    expect(css).toMatch(/\.atlas-pswp\s*\{[^}]*pointer-events:\s*auto/);
  });
});
