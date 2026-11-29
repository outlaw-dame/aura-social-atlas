import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  VOICE_COPY_CACHE_MS, getVoiceCopy, putVoiceCopy, protectVoiceTokens, acceptVoiceCopy,
} from '../src/lib/translation/voice-copy-cache';
import { voiceCopyGroups } from '../src/components/social/VoiceCopy';
import type { Voice } from '../src/lib/voices';

const NOW = Date.parse('2026-11-29T15:00:00Z');
function memory() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    inspect: () => values,
  };
}
const input = {
  handle: '@artist@pixelfed.social',
  bio: 'I paint open-source landscapes.',
  topic: 'Digital art & illustration',
  target: 'es',
};
const result = { bio: 'Pinto paisajes de código abierto.', topic: 'Arte e ilustración digital', via: 'deepl' as const };

describe('creator translation cache: public content, target and bounded persistence', () => {
  test('round-trip persists across page loads and validates original biography and specialty independently', () => {
    const store = memory();
    expect(getVoiceCopy(input, store, NOW)).toBeNull();
    expect(putVoiceCopy(input, result, store, NOW)).toBe(true);
    expect(getVoiceCopy(input, store, NOW + 60_000)).toEqual(result);
    expect(getVoiceCopy({ ...input, target: 'fr' }, store, NOW + 60_000)).toBeNull();
    expect(getVoiceCopy({ ...input, bio: 'I painted a new picture.' }, store, NOW + 60_000)).toBeNull();
    expect(getVoiceCopy({ ...input, topic: 'Photography' }, store, NOW + 60_000)).toBeNull();
    expect(getVoiceCopy({ ...input, handle: '@other@pixelfed.social' }, store, NOW + 60_000)).toBeNull();
  });
  test('a dated translation is never shown again after expiration, nor if the clock travels backward', () => {
    const store = memory();
    putVoiceCopy(input, result, store, NOW);
    expect(getVoiceCopy(input, store, NOW + VOICE_COPY_CACHE_MS)).toEqual(result);
    expect(getVoiceCopy(input, store, NOW + VOICE_COPY_CACHE_MS + 1)).toBeNull();
    expect(getVoiceCopy(input, store, NOW - 1)).toBeNull();
  });
  test('caps cache size and count and treats blocked or corrupted storage as a miss', () => {
    const store = memory();
    for (let i = 0; i < 110; i++) {
      expect(putVoiceCopy({ ...input, handle: `@artist${i}@pixelfed.social` }, result, store, NOW)).toBe(true);
    }
    const raw = [...store.inspect().values()][0]!;
    const obj = JSON.parse(raw);
    expect(obj.version).toBe(1);
    expect(obj.entries.length).toBeLessThanOrEqual(70);
    expect(raw.length).toBeLessThanOrEqual(120000);
    const blocked = { getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); } };
    expect(getVoiceCopy(input, blocked, NOW)).toBeNull();
    expect(putVoiceCopy(input, result, blocked, NOW)).toBe(false);
  });
  test('never accepts oversized, missing or unsafely shaped translation outputs', () => {
    expect(acceptVoiceCopy(['Hola', 'Diseño'], 2)).toEqual(['Hola', 'Diseño']);
    expect(acceptVoiceCopy(['Hola'], 2)).toBeNull();
    expect(acceptVoiceCopy(['x'.repeat(1601)], 1)).toBeNull();
    expect(acceptVoiceCopy([null], 1)).toBeNull();
  });
});

describe('no creator identifiers are rewritten by a translation engine', () => {
  test('protects mentions, links, hashtags and custom emoji and restores original bytes', () => {
    const text = 'Artist @luna@pixelfed.social uses #OpenArt with https://example.org/art and :sparkle:';
    const job = protectVoiceTokens(text);
    expect(job.prepared).not.toContain('@luna@pixelfed.social');
    expect(job.prepared).not.toContain('https://example.org/art');
    expect(job.restore(job.prepared.replace('Artist ', 'Artiste ')))
      .toBe(text.replace('Artist ', 'Artiste '));
    expect(job.restore(job.prepared.replace('__ATLASVOICE_0__', ''))).toBeNull();
    expect(job.restore(job.prepared + ' __ATLASVOICE_0__')).toBeNull();
  });
});

describe('language direction for mixed-language creator descriptions', () => {
  const voice: Pick<Voice, 'bio' | 'topic'> = {
    bio: 'Illustrator drawing in Paris.', topic: 'Arts & comics',
  };
  test('groups English bio and editorial specialty for one English→French request', () => {
    expect(voiceCopyGroups(voice, 'fr', 'en')).toEqual([
      { source: 'en', fields: ['bio', 'topic'], texts: [voice.bio, voice.topic] },
    ]);
  });
  test('treats Japanese bio and English category as separate language pairs', () => {
    expect(voiceCopyGroups({ bio: '日本語で漫画を描きます。', topic: 'Comics' }, 'fr', 'ja'))
      .toEqual([
        { source: 'ja', fields: ['bio'], texts: ['日本語で漫画を描きます。'] },
        { source: 'en', fields: ['topic'], texts: ['Comics'] },
      ]);
  });
  test('does not translate already-English fields but can translate foreign bio to English', () => {
    expect(voiceCopyGroups(voice, 'en', 'en')).toEqual([]);
    expect(voiceCopyGroups({ bio: 'Hola artistas', topic: 'Comics' }, 'en', 'es'))
      .toEqual([{ source: 'es', fields: ['bio'], texts: ['Hola artistas'] }]);
  });
  test('unknown bio language never masquerades as English and uses a separate auto-detection group', () => {
    expect(voiceCopyGroups(voice, 'fr', null))
      .toEqual([
        { source: undefined, fields: ['bio'], texts: [voice.bio] },
        { source: 'en', fields: ['topic'], texts: [voice.topic] },
      ]);
  });
});

describe('desktop/mobile and consent are shared, not duplicated', () => {
  test('prefers app target, reacts to browser/device change, uses one shared service, and fails to originals', () => {
    const v = readFileSync('src/components/social/VoiceCopy.tsx', 'utf8');
    const desktop = readFileSync('src/components/social/VoicesToKnow.tsx', 'utf8');
    const mobile = readFileSync('src/components/f7/Discover.tsx', 'utf8');
    expect(v).toContain('targetOf(prefs, browsers)');
    expect(v).toContain("addEventListener('languagechange', refresh)");
    expect(v).toContain("(!manual && !prefs.autoCloud)");
    expect(v).toContain('useVoiceTranslationService');
    expect(v).toContain('getVoiceCopy(input)');
    expect(v).toContain('putVoiceCopy(input, result)');
    expect(v).toContain('Show original');
    expect(v).toContain('Show translation');
    expect(desktop).toContain('<VoiceCopy voice={v} service={translation} />');
    expect(mobile).toContain('<VoiceCopy voice={x} service={v.translation} phone />');
    expect(desktop).toContain('recentlyActiveVoices(candidatePool, activityDates, clockNow)');
  });
});
