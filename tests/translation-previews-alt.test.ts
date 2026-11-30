import { describe, expect, test } from 'bun:test';
import { previewDetectionText, textsJob, translationJob } from '../src/lib/translation/segments';
import { engines, offer } from '../src/lib/translation/plan';
import { fromStatuses, selectedImageAlt, type FedizenPost } from '../src/lib/fedizen-feed';
import type { TranslationPrefs } from '../src/lib/translation/prefs';

const post = (extra: Partial<FedizenPost>): FedizenPost => ({ id: '1', statusId: '1', author: 'a', handle: '@a@x.example', paragraphs: [], url: 'https://x.example/1', ...extra });
const prefs = { enabled: true, auto: false, autoCloud: false, useDevice: true, cloud: 'deepl', target: 'en', read: ['en'] } as unknown as TranslationPrefs;

describe('Translating image descriptions', () => {
  test("a post's alt text is translated with its text and put back in order", () => {
    const p = post({ paragraphs: ['今夜の月'], alt: ['薄雲越しの三日月', '', '🌙'] });
    for (const mode of ['plain', 'html'] as const) {
      const job = translationJob(p, mode);
      // The text and one description with words; an empty one and an emoji-only one aren't sent.
      expect(job.texts.length).toBe(2);
      const out = job.build(['Tonight’s moon', 'A crescent moon through thin cloud']);
      expect(out.paragraphs).toEqual(['Tonight’s moon']);
      expect(out.alt).toEqual(['A crescent moon through thin cloud', '', '🌙']);
    }
  });

  test('mentions, hashtags and links in a description are kept exactly', () => {
    const job = translationJob(post({ paragraphs: ['x'], alt: ['Foto von @ana@example.social bei #Nacht https://x.example/a'] }), 'plain');
    expect(job.texts[1]).toBe('Foto von {0} bei {1} {2}');
    expect(job.build(['x', 'Photo by {0} at {1} {2}']).alt).toEqual(['Photo by @ana@example.social at #Nacht https://x.example/a']);
    // An engine that lost a placeholder still gets it back.
    expect(job.build(['x', 'Photo by {0} at night']).alt?.[0]).toContain('#Nacht');
  });

  test('first image without ALT must not inherit a later attachment description', () => {
    const [p] = fromStatuses([{
      id: 'fed1', media_attachments: [
        { type: 'image', preview_url: 'https://media.example/first.jpg', description: null },
        { type: 'image', preview_url: 'https://media.example/later.jpg', description: 'Second image of a moon' },
      ],
    }]);
    expect(p.image).toBe('https://media.example/first.jpg');
    expect(p.alt).toEqual(['Second image of a moon']);
    expect(p.imageAltIndex).toBeNull();
    expect(selectedImageAlt(p)).toBeUndefined();
    const translated = translationJob(p, 'plain').build(['Second image shows the moon']);
    expect(selectedImageAlt(translated)).toBeUndefined();
  });

  test('ALT for a chosen image remains paired after descriptions of other attachment types and translation', () => {
    const [p] = fromStatuses([{
      id: 'fed2', media_attachments: [
        { type: 'video', description: 'Soundtrack of the night' },
        { type: 'image', preview_url: 'https://media.example/first.jpg', description: 'Crescent moon' },
        { type: 'image', preview_url: 'https://media.example/second.jpg', description: 'Sunset over water' },
      ],
    }]);
    expect(p.alt).toEqual(['Soundtrack of the night', 'Crescent moon', 'Sunset over water']);
    expect(p.imageAltIndex).toBe(1);
    expect(selectedImageAlt(p)).toBe('Crescent moon');
    const translated = translationJob(p, 'plain').build([
      'Music for the night', 'Waxing crescent', 'Sunset over the sea',
    ]);
    expect(translated.alt).toEqual(['Music for the night', 'Waxing crescent', 'Sunset over the sea']);
    expect(selectedImageAlt(translated)).toBe('Waxing crescent');
  });

  test('a post without descriptions is unchanged', () => {
    const p = post({ paragraphs: ['Hola'] });
    expect('alt' in translationJob(p, 'plain').build(['Hello'])).toBe(false);
  });
});

describe('Translating link previews on their own', () => {
  test('title and summary round-trip in both forms, keeping addresses and escaping markup', () => {
    for (const mode of ['plain', 'html'] as const) {
      const job = textsJob(['Ein Leitfaden <für> Reparaturen', 'Mehr unter https://x.example/a'], mode);
      if (mode === 'html') expect(job.texts[0]).toBe('Ein Leitfaden &lt;für&gt; Reparaturen');
      const out = job.build(mode === 'html'
        ? ['A guide &lt;to&gt; repairs', 'More at <span translate="no" data-k="0">https://x.example/a</span>']
        : ['A guide <to> repairs', 'More at {0}']);
      expect(out).toEqual(['A guide <to> repairs', 'More at https://x.example/a']);
    }
  });

  test('an empty answer keeps the original', () => {
    expect(textsJob(['Titel', ''], 'plain').build(['', ''])).toEqual(['Titel', '']);
  });

  test("detection reads the preview's words, not its addresses", () => {
    expect(previewDetectionText('Leitfaden', 'Mehr: https://x.example/a #tag')).toBe('Leitfaden Mehr:');
  });

  test("a preview goes to the service only when the post sharing it could (its audience)", () => {
    const stand = (visibility?: FedizenPost['visibility']) => post({ paragraphs: ['Ein Leitfaden'], visibility });
    const o = { manual: true, device: true, cloudReady: true };
    expect(engines(stand('public'), prefs, o)).toEqual(['device', 'deepl']);
    expect(engines(stand('direct'), prefs, o)).toEqual(['device']);
    expect(engines({ ...stand(undefined), statusId: undefined }, prefs, o)).toEqual(['device']);
    // A sharing post without an audience lends its status id: the service is tried after Fedizen says who may see it.
    expect(engines({ ...stand(undefined), statusId: '7' }, prefs, o)).toEqual(['device', 'deepl']);
    expect(offer(stand('public'), 'de', prefs, ['en'])).toBe(true);
    expect(offer(stand('public'), 'en', prefs, ['en'])).toBe(false);
  });
});
