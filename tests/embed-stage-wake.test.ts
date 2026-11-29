import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// EmbedStage follows every frame only while something moves and otherwise checks every 500 ms (embedFramePace).
// The player's own changes don't scroll, resize or mutate anything outside it, so without waking the loop they
// waited for that check: measured in the Device Lab, folding, the arrow keys and letting go after a drag took up to
// ~440–520 ms to move the dock; with these wakes, under 50 ms.
const src = readFileSync(new URL('../src/components/social/EmbedStage.tsx', import.meta.url), 'utf8');

describe('The docked player answers at once', () => {
  test('the frame loop hands out its wake-up and takes it back when it stops', () => {
    expect(src).toContain('wake.current = onMove;');
    expect(src).toContain("wake.current = () => {};");
  });
  test('another corner, folding and showing place it on the next frame', () => {
    expect(src).toMatch(/useEffect\(\(\) => \{ wake\.current\(\); \}, \[corner, s\.collapsed\]\)/);
  });
  test('letting go after a drag glides at once, even back to the same corner', () => {
    const endDrag = src.slice(src.indexOf('const endDrag'), src.indexOf('const onKeyDown'));
    expect(endDrag).toContain('if (d?.moved) wake.current();');
  });
  test('a picture or embed loading in a post is followed (load is caught while capturing)', () => {
    expect(src).toContain("document.addEventListener('load', onMove, true);");
    expect(src).toContain("document.removeEventListener('load', onMove, true);");
  });
});
