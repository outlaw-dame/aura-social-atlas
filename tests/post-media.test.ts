import { describe, expect, test } from 'bun:test';
import { attachmentsOf, fromStatuses, mediaOf } from '../src/lib/fedizen-feed';
import { videoFromAttachment } from '../src/lib/fedi-video';
import { focusOf, viewerItems } from '../src/lib/post-media';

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

  test('sounds, unprocessed images and the video each keep their own description', () => {
    const a = attachmentsOf([
      { type: 'video', url: 'https://files.example/v.mp4', description: 'A dog catching a ball' },
      { type: 'audio', url: 'https://files.example/s.mp3', preview_url: 'https://files.example/cover.jpg', description: 'Birdsong at dawn', meta: { original: { duration: 61.4 } } },
      // Fedizen couldn't process it: the original, named as an image, is shown from where it came from.
      { type: 'unknown', url: 'https://fedizen.example/missing', remote_url: 'https://remote.example/media/photo.JPG', description: 'A remote photo' },
      { type: 'unknown', remote_url: 'https://remote.example/media/notes.pdf' },
      { type: 'audio', url: 'http://plain.example/s.mp3' },
    ]);
    expect(a.videoAltIndex).toBe(0);
    expect(a.audio).toEqual([{ url: 'https://files.example/s.mp3', cover: 'https://files.example/cover.jpg', duration: 61, altIndex: 1 }]);
    expect(a.media).toEqual([{ url: 'https://remote.example/media/photo.JPG', altIndex: 2 }]);
  });

  test("an attached video's description is alt text, not a title, for the card to badge", () => {
    expect(videoFromAttachment({ type: 'gifv', url: 'https://files.mastodon.social/g.mp4', description: 'A cat waving' }, 'https://x.example/1')).toMatchObject({ gif: true, alt: 'A cat waving' });
    expect(videoFromAttachment({ type: 'video', url: 'https://files.mastodon.social/v.mp4' }, 'https://x.example/1')?.alt).toBeUndefined();
  });

  test("a cropped image keeps the author's focal point in view", () => {
    expect(focusOf({ focus: { x: 0.5, y: -0.5 } })).toBe('75% 75%');
    expect(focusOf({ focus: { x: -1, y: 1 } })).toBe('0% 0%');
    expect(focusOf({ focus: { x: 0, y: 0 } })).toBeUndefined();
    expect(focusOf({ focus: { x: 2, y: 0 } })).toBeUndefined();
    expect(focusOf({ focus: { x: 'a', y: 0 } })).toBeUndefined();
    expect(mediaOf([{ type: 'image', url: 'https://files.example/a.jpg', meta: { focus: { x: -0.2, y: 0.6 } } }])[0].focus).toBe('40% 20%');
    expect(viewerItems({ media: [{ url: 'https://files.example/a.jpg', focus: 'url(x) 1%' }] })[0].focus).toBeUndefined();
  });

  test("a preview image uses the description the reader recorded as its own, or none", () => {
    expect(viewerItems({ image: 'https://files.example/a.jpg', alt: ['A clip', 'A harbour'], imageAltIndex: 1 })[0].alt).toBe('A harbour');
    expect(viewerItems({ image: 'https://files.example/a.jpg', alt: ['A clip'], imageAltIndex: null })[0].alt).toBeUndefined();
  });
});
