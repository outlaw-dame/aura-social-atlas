import { describe, expect, test } from 'bun:test';
import { fromStatuses, mediaOf } from '../src/lib/fedizen-feed';
import { viewerItems } from '../src/lib/post-media';

const meta = (w: number, h: number) => ({ original: { width: w, height: h }, small: { width: w / 4, height: h / 4 } });

describe("A post's images in the media viewer", () => {
  test('every image, at full size, with its shape and its own description, in order', () => {
    const media = mediaOf([
      { type: 'image', url: 'https://files.example/a.jpg', preview_url: 'https://files.example/a-small.jpg', description: 'A harbour at dawn', meta: meta(4000, 3000) },
      { type: 'image', url: 'https://files.example/b.jpg', preview_url: 'https://files.example/b-small.jpg', description: '', meta: null },
      { type: 'video', url: 'https://files.example/c.mp4', description: 'A clip' },
      { type: 'image', url: 'javascript:alert(1)', preview_url: 'https://files.example/d-small.jpg', description: 'Boats' },
    ]);
    expect(media).toEqual([
      { url: 'https://files.example/a.jpg', preview: 'https://files.example/a-small.jpg', w: 4000, h: 3000, altIndex: 0 },
      { url: 'https://files.example/b.jpg', preview: 'https://files.example/b-small.jpg' },
      // No usable full copy: the preview is shown. Its description comes after the video's.
      { url: 'https://files.example/d-small.jpg', preview: 'https://files.example/d-small.jpg', altIndex: 2 },
    ]);
  });

  test("descriptions come from the post's own list, so a translated post shows translated ones", () => {
    const [p] = fromStatuses([{ id: '1', content: '<p>hi</p>', account: { acct: 'ann@example.social' }, media_attachments: [
      { type: 'image', url: 'https://files.example/a.jpg', description: 'Un port à l’aube', meta: meta(1200, 800) },
      { type: 'image', url: 'https://files.example/b.jpg', description: 'Des bateaux' },
    ] }] as never);
    expect(viewerItems(p).map(i => i.alt)).toEqual(['Un port à l’aube', 'Des bateaux']);
    expect(viewerItems({ ...p, alt: ['A harbour at dawn', 'Boats'] }).map(i => i.alt)).toEqual(['A harbour at dawn', 'Boats']);
    expect(viewerItems(p)[0]).toMatchObject({ w: 1200, h: 800 });
  });

  test('a post with only a preview image shows that; its description only when it can only be its own', () => {
    expect(viewerItems({ image: 'https://files.example/a.jpg', imageSize: { w: 10, h: 5 }, alt: ['Only one'] })).toEqual([{ url: 'https://files.example/a.jpg', preview: 'https://files.example/a.jpg', w: 10, h: 5, alt: 'Only one' }]);
    expect(viewerItems({ image: 'https://files.example/a.jpg', alt: ['One', 'Two'] })[0].alt).toBeUndefined();
    expect(viewerItems({ image: '/assets/local.jpg' })).toHaveLength(1);
    expect(viewerItems({ image: '//evil.example/x.jpg' })).toEqual([]);
    expect(viewerItems({ image: 'http://plain.example/x.jpg' })).toEqual([]);
    expect(viewerItems({})).toEqual([]);
  });

  test("a preview image uses the description the reader recorded as its own, or none", () => {
    expect(viewerItems({ image: 'https://files.example/a.jpg', alt: ['A clip', 'A harbour'], imageAltIndex: 1 })[0].alt).toBe('A harbour');
    expect(viewerItems({ image: 'https://files.example/a.jpg', alt: ['A clip'], imageAltIndex: null })[0].alt).toBeUndefined();
  });
});
