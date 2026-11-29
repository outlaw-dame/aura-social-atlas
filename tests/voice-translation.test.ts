import { afterEach, describe, expect, test } from 'bun:test';
import { translateTexts } from '../src/lib/intelligence/tasks';
import { requireLivePermission } from '../src/lib/intelligence/llm';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
import { readFileSync } from 'node:fs';
import {
  VOICE_COPY_CACHE_MS, getVoiceCopy, putVoiceCopy, protectVoiceTokens, acceptVoiceCopy,
  mayContinueVoiceTranslation,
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
  test('topic-only creators with no biography are cached without a paid retranslation', () => {
    const store = memory();
    const onlyTopic = { ...input, bio: '' };
    const translated = { ...result, bio: '' };
    expect(putVoiceCopy(onlyTopic, translated, store, NOW)).toBe(true);
    expect(getVoiceCopy(onlyTopic, store, NOW + 60_000)).toEqual(translated);
    expect(getVoiceCopy({ ...onlyTopic, bio: 'New biography' }, store, NOW)).toBeNull();
  });
  test('English and Portuguese dialects never share a cached translation', () => {
    const store = memory();
    const european = { ...input, target: 'pt-PT' };
    const brazilian = { ...input, target: 'pt-BR' };
    expect(putVoiceCopy(european, { ...result, bio: 'Desenho paisagens.', topic: 'Arte' }, store, NOW)).toBe(true);
    expect(getVoiceCopy(european, store, NOW + 1)?.bio).toBe('Desenho paisagens.');
    expect(getVoiceCopy(brazilian, store, NOW + 1)).toBeNull();
    expect(putVoiceCopy(brazilian, { ...result, bio: 'Eu desenho paisagens.', topic: 'Arte' }, store, NOW + 2)).toBe(true);
    expect(getVoiceCopy(european, store, NOW + 3)?.bio).toBe('Desenho paisagens.');
    expect(getVoiceCopy(brazilian, store, NOW + 3)?.bio).toBe('Eu desenho paisagens.');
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

describe('queued cloud translation consent, account and freshness fencing', () => {
  const start = { key: 'profile:es', scope: 'accountA|en-es|deepl|auto' };
  const current = { ...start, enabled: true };
  test('permits only the same committed request under the same consent', () => {
    expect(mayContinueVoiceTranslation(start, current, true)).toBe(true);
    expect(mayContinueVoiceTranslation(start, { ...current, enabled: false }, true)).toBe(false);
    expect(mayContinueVoiceTranslation(start, { ...current, scope: 'accountA|en-es|deepl|NO-auto' }, true)).toBe(false);
    expect(mayContinueVoiceTranslation(start, { ...current, scope: 'accountB|en-es|deepl|auto' }, true)).toBe(false);
    expect(mayContinueVoiceTranslation(start, { ...current, scope: 'accountA|en-es|ai|auto' }, true)).toBe(false);
    expect(mayContinueVoiceTranslation(start, { ...current, key: 'profile:fr' }, true)).toBe(false);
    expect(mayContinueVoiceTranslation(start, current, false)).toBe(false);
  });
  test('the translation loop rechecks the current generation before each external call and state write', () => {
    const source = readFileSync('src/components/social/VoiceCopy.tsx', 'utf8');
    expect(source).toContain('const started = { key, scope: service.scope }');
    expect(source).toContain('if (!allowed()) return null;');
    expect(source).toContain('currentRequest.current.service.translate(');
    expect(source).toContain('manual, allowed,');
    expect(source).toContain('if (!permitted() || !cloud || !user || (!manual && !prefs.autoCloud)) return null;');
    expect(source).toContain('if (!permitted()) return null;');
    expect(source).toContain('if (!allowed()) return;');
    expect(source).toContain('useLayoutEffect(() => { currentRequest.current = { key, service }; }');
    // The old spinner cannot survive consent revocation, a provider switch or
    // a target-language switch while retaining stale automatic-attempt state.
    expect(source).toContain('const attemptKey = JSON.stringify([key, service.scope])');
    expect(source).toContain('useEffect(() => { setStatus(null); }, [service.scope])');
    expect(source).toContain('status.scope === service.scope && status.busy');
    expect(source).toContain('status.scope === service.scope && status.failed');
    expect(source).toContain('attempted.current === attemptKey');
    const aiRunner = readFileSync('src/components/social/useIntelligence.tsx', 'utf8');
    expect(aiRunner).toContain('permitted?: () => boolean');
    expect(aiRunner).toContain('if (permitted && !permitted()) throw new Error(\'translation-cancelled\');');
    expect(aiRunner).toContain('const c = await d.deviceCredential(id, k.id);');
    expect(aiRunner).toContain('const worker = await tasks();');
    expect(aiRunner).toContain('}, true, permitted)');
    expect(source).toContain('}, permitted).catch(');
  });
});

describe('schema-output retries cannot outlive translation consent', () => {
  test('live permission rejects a revoked request before any dispatch', () => {
    expect(() => requireLivePermission(() => false)).toThrow('translation-cancelled');
    expect(() => requireLivePermission(() => true)).not.toThrow();
    expect(() => requireLivePermission()).not.toThrow();
  });
  test('a 400 reply after consent revocation never sends the same biography on plain-format retry', async () => {
    let allowed = true;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      allowed = false;
      return new Response('{"error":{"code":400}}', { status: 400 });
    }) as typeof fetch;
    await expect(translateTexts(
      { provider: 'google', key: 'test-only-not-a-credential' }, 'gemini-test-model',
      { target: 'fr', texts: ['Public creator biography in English'] }, () => allowed,
    )).rejects.toThrow('translation-cancelled');
    expect(requests).toBe(1);
  });
  test('reviewed fallback dispatch and AI-key path both check consent after awaits', () => {
    const llm = readFileSync('src/lib/intelligence/llm.ts', 'utf8');
    const tasks = readFileSync('src/lib/intelligence/tasks.ts', 'utf8');
    const runner = readFileSync('src/components/social/useIntelligence.tsx', 'utf8');
    expect(llm).toContain('requireLivePermission(permitted);');
    expect(llm).toContain('Schema fallback starts a separate request after the first 400 response.');
    expect(tasks).toContain('}, permitted));');
    expect(runner).toContain('worker.translateTexts(c, model, req, permitted)');
  });
});

describe('desktop/mobile and consent are shared, not duplicated', () => {
  test('prefers app target, reacts to browser/device change, uses one shared service, and fails to originals', () => {
    const v = readFileSync('src/components/social/VoiceCopy.tsx', 'utf8');
    const desktop = readFileSync('src/components/social/VoicesToKnow.tsx', 'utf8');
    const mobile = readFileSync('src/components/f7/Discover.tsx', 'utf8');
    expect(v).toContain('targetLocaleOf(targetOf(prefs, browserLanguages(browsers)), browsers)');
    expect(v).toContain("addEventListener('languagechange', refresh)");
    expect(v).toContain('target: deeplTarget(target, target)');
    expect(v).toContain('needs && service.enabled && !service.hasEngine');
    expect(v).toContain('Translation needs a service in Settings → Intelligence.');
    expect(desktop).not.toContain('translation.enabled && !translation.hasEngine');
    expect(mobile).not.toContain('v.translation.enabled && !v.translation.hasEngine');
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
