import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { instanceTranslationPatch } from '../src/lib/translation/instance';
import { postTranslationCacheKey } from '../src/lib/translation/cache-key';
import { instanceTranslationAdmission, instanceTranslationCapability } from '../src/lib/translation/instance-capability';
import { POST_HTTP_URL_RE, trimPostUrl } from '../src/lib/post-url';
import { engines, noEngine } from '../src/lib/translation/plan';
import { parseTranslation } from '../src/lib/translation/prefs';
import { fedizenTranslateStatus } from '../src/lib/fedizen.server';
import { resetRateLimitState } from '../src/lib/fedizen-rate-limit';
import type { FedizenPost } from '../src/lib/fedizen-feed';

const id = '01INSTANCEPOST';
const post = (patch: Partial<FedizenPost> = {}): FedizenPost => ({
  id, statusId: id, author: 'Artist', handle: '@artist@fedizen.net',
  url: 'https://fedizen.net/post/' + id,
  paragraphs: ['Bonjour le monde'], visibility: 'public',
  rich: [{ t: 'p', c: [{ t: 'text', v: 'Bonjour le monde ' },
    { t: 'link', href: 'https://example.com/doc', c: [{ t: 'text', v: 'document' }] }] }],
  cw: 'Avertissement',
  poll: ['Oui', 'Non'],
  pollState: { id: 'poll1', options: [{ title: 'Oui' }, { title: 'Non' }],
    multiple: false, expired: false, voted: false, ownVotes: [] },
  alt: ['Une image'],
  ...patch,
});
const response = {
  content: '<p>Hello <strong>world</strong> <a href="https://example.com/doc">link</a></p>',
  spoiler_text: 'Warning',
  language: 'en', detected_source_language: 'fr', provider: 'LibreTranslate',
  poll: { id: 'poll1', options: [{ title: 'Yes' }, { title: 'No' }] },
  media_attachments: [{ id: 'unknown-media-id', description: 'A picture' }],
};

describe('translation cache/dispatch identity', () => {
  test('owner, source, locale and selected provider use one stable canonical key', () => {
    const o = { cloud: 'instance' as const, useDevice: false, where: 'server', provider: null };
    const key = postTranslationCacheKey('owner-post', 'en', 'fr', o);
    expect(key).toBe(postTranslationCacheKey('owner-post', 'en', 'fr', o));
    expect(key).not.toBe(postTranslationCacheKey('other-owner', 'en', 'fr', o));
    expect(key).not.toBe(postTranslationCacheKey('owner-post', 'en', 'de', o));
    expect(key).not.toBe(postTranslationCacheKey('owner-post', 'de', 'fr', o));
    expect(key).not.toBe(postTranslationCacheKey('owner-post', 'en', 'fr', { ...o, cloud: 'deepl' }));
    expect(key).not.toBe(postTranslationCacheKey('owner-post', 'en', 'fr', { ...o, useDevice: true }));
    expect(key).not.toBe(postTranslationCacheKey('owner-post', 'en', 'fr', { ...o, where: null }));
    expect(postTranslationCacheKey('owner-post', 'en', 'fr', { ...o, where: null })).toBe(
      postTranslationCacheKey('owner-post', 'en', 'fr', { ...o, where: null }));
    const source = readFileSync('src/components/social/useTranslation.tsx', 'utf8');
    expect(source).toContain('const cacheKey = keyFor(lang);');
    expect(source).toContain('const key = keyFor(from);');
    expect(source).toContain('if (manual && from !== lang) latest.current = key;');
    expect(source).not.toContain('JSON.stringify([identity, target, from])');
  });
});

describe('server-authoritative instance translation capability', () => {
  test('only a boolean advertised flag determines support', () => {
    expect(instanceTranslationCapability({ configuration: { translation: { enabled: false } } })).toBe('disabled');
    expect(instanceTranslationCapability({ configuration: { translation: { enabled: true } } })).toBe('available');
    for (const metadata of [
      null, undefined, true, [], {}, { configuration: null },
      { configuration: [] }, { configuration: {} },
      { configuration: { translation: null } },
      { configuration: { translation: { enabled: 'false' } } },
      { configuration: { translation: { enabled: 0 } } },
      { configuration: { translation: { enabled: 'true' } } },
    ]) expect(instanceTranslationCapability(metadata)).toBe('unknown');
  });

  test('admission decision is bounded and fails closed for bad HTTP statuses', () => {
    const test = (status: number, data: unknown[] = []) =>
      instanceTranslationAdmission({ status, data });
    expect(test(200, [{ configuration: { translation: { enabled: false } } }])).toBe('unsupported-instance');
    expect(test(200, [{ configuration: { translation: { enabled: true } } }])).toBe('allow');
    expect(test(200, [{ configuration: { translation: {} } }])).toBe('allow');
    expect(test(404)).toBe('allow'); // discovery route may not be exposed
    expect(test(401)).toBe('not-connected');
    expect(test(403)).toBe('not-connected');
    expect(test(429)).toBe('rate-limited');
    for (const status of [0, 201, 204, 300, 301, 302, 307, 308, 400, 405, 422, 500, 502, 503, 504])
      expect(test(status)).toBe('unavailable');
  });

  test('server POST checks metadata before any status read or provider translation', () => {
    const api = readFileSync('src/lib/translation.functions.ts', 'utf8');
    const request = api.slice(api.indexOf('export const translateWithInstance'));
    const capability = request.indexOf("const capability = await fedizenGet(grant.access_token, '/api/v2/instance');");
    const guard = request.indexOf("if (admission !== 'allow') return { error: admission }");
    const proof = request.indexOf('const check = async () =>');
    const translation = request.indexOf('const translated = await fedizenTranslateStatus(');
    expect(capability).toBeGreaterThan(0);
    expect(guard).toBeGreaterThan(capability);
    expect(guard).toBeLessThan(proof);
    expect(proof).toBeLessThan(translation);
    expect(request).toContain('instanceTranslationAdmission(capability)');
    const discovery = api.slice(api.indexOf('export const getInstanceTranslationSupport'),
      api.indexOf('export const translateWithInstance'));
    expect(discovery).toContain('instanceTranslationCapability(result.data[0])');
  });
});

describe('instance translation presentation', () => {
  test('closed model preserves identity, translated body, spoiler and correctly identified poll', () => {
    const result = instanceTranslationPatch(post(), response);
    expect(result).not.toBeNull();
    expect(result!.patch.paragraphs.join(' ')).toContain('Hello');
    expect(result!.patch.cw).toBe('Warning');
    expect(result!.patch.poll).toEqual(['Yes', 'No']);
    expect(result!.patch.pollState?.options.map(o => o.title)).toEqual(['Yes', 'No']);
    expect(result!.patch).not.toHaveProperty('alt'); // no attachment-ID proof in normalized source
    expect(result!.patch).not.toHaveProperty('visibility');
    expect(result!.patch).not.toHaveProperty('statusId');
    expect(result!.provider).toBe('LibreTranslate');
    expect(instanceTranslationPatch(post(), { ...response, language: 'fr' }, 'en')).toBeNull();
    const rich = result!.patch.rich;
    expect(rich && JSON.stringify(rich)).toContain('https://example.com/doc');
  });

  test('post renderer and instance translator share the exact URL parser', () => {
    const rendering = readFileSync('src/components/social/PostPeople.tsx', 'utf8');
    const proof = readFileSync('src/lib/translation/instance.ts', 'utf8');
    expect(rendering).toContain('text.matchAll(POST_HTTP_URL_RE)');
    expect(rendering).toContain('trimPostUrl(m[0])');
    expect(proof).toContain('v.matchAll(POST_HTTP_URL_RE)');
    expect(proof).toContain('trimPostUrl(m[0])');
    for (const marker of ["'", '`']) {
      const url = 'https://trusted.example' + marker + '@evil.example/pay';
      const seen = [...url.matchAll(POST_HTTP_URL_RE)][0];
      expect(seen).toBeDefined();
      expect(trimPostUrl(seen![0])).toBe(url);
      expect(new URL(trimPostUrl(seen![0])).hostname).toBe('evil.example');
    }
  });

  test('a translator cannot change links, insert new clickable URLs, or inject a link into plain body', () => {
    const trusted = instanceTranslationPatch(post(), response);
    expect(trusted).not.toBeNull();
    const altered = instanceTranslationPatch(post(), {
      ...response, content: response.content.replace('https://example.com/doc', 'https://evil.example/phishing'),
    });
    expect(altered).toBeNull();
    const injected = instanceTranslationPatch(post(), {
      ...response, content: response.content + '<p>Visit https://malicious.example/payments</p>',
    });
    expect(injected).toBeNull();
    const withoutSourceLink = post({ rich: undefined, paragraphs: ['Bonjour le monde'] });
    expect(instanceTranslationPatch(withoutSourceLink, response)).toBeNull();
    const plainUrl = instanceTranslationPatch(post(), {
      ...response, content: '<p>Hello world https://example.com/doc</p>',
    });
    expect(plainUrl).not.toBeNull();
    // PostBody's auto-link parser includes apostrophes within URLs.
    // Do not allow a translator to append one and change the target while
    // the validator only sees the prefix.
    const prefixPost = post({ paragraphs: ['https://example.com'],
      rich: [{ t: 'p', c: [{ t: 'link', href: 'https://example.com',
        c: [{ t: 'text', v: 'original link' }] }] }],
    });
    const apostrophe = instanceTranslationPatch(prefixPost, {
      ...response, content: "<p>Visit https://example.com'changed</p>",
    });
    expect(apostrophe).toBeNull();
    for (const marker of ["'", '`']) {
      // In WHATWG URL parsing the @ makes evil.example the actual host,
      // whereas a prefix-only validator could have approved trusted.example.
      const userinfo = instanceTranslationPatch(
        post({ paragraphs: ['https://trusted.example/'], rich: undefined }),
        { ...response, content: '<p>Click https://trusted.example' + marker + '@evil.example/pay</p>' },
      );
      expect(userinfo).toBeNull();
    }
  });

  test('long-form article standfirst takes translated spoiler text but keeps title and identity', () => {
    const article = post({ cw: undefined,
      longform: { title: 'Le Roman', lede: 'Résumé en français' },
    });
    const translated = instanceTranslationPatch(article, response);
    expect(translated).not.toBeNull();
    expect(translated!.patch.longform).toEqual({ title: 'Le Roman', lede: 'Warning' });
    expect(translated!.patch.cw).toBeUndefined();
    expect(translated!.patch).not.toHaveProperty('id');
    expect(translated!.patch).not.toHaveProperty('visibility');
  });

  test('remote HTML is never rendered or returned as raw markup', () => {
    const malicious = { ...response,
      content: '<script>alert(1)</script><p onclick="x()">Bonjour <img src=x onerror="alert(2)"> <a href="javascript:alert(3)">evil</a></p>',
    };
    const result = instanceTranslationPatch(post(), malicious);
    expect(result).not.toBeNull();
    const text = JSON.stringify(result!.patch);
    expect(text).not.toContain('onclick');
    expect(text).not.toContain('onerror');
    expect(text).not.toContain('javascript:');
    expect(text).not.toContain('alert(1)');
  });

  test('accepts both official Mastodon poll shapes and safe numeric IDs', () => {
    const native = post({ pollState: { ...post().pollState!, id: '34858' } });
    const numeric = instanceTranslationPatch(native, {
      ...response,
      poll: [{ id: 34858, options: [{ title: 'Yes' }, { title: 'No' }] }],
      media_attachments: [{ id: 22345792, description: 'An image' }],
    });
    expect(numeric).not.toBeNull();
    expect(numeric!.patch.pollState?.options.map(o => o.title)).toEqual(['Yes', 'No']);
    expect(numeric!.patch).not.toHaveProperty('alt');
    const canonical = instanceTranslationPatch(native, {
      ...response,
      poll: { id: '34858', options: [{ title: 'Yes' }, { title: 'No' }] },
      media_attachments: [{ id: '22345792', description: 'An image' }],
    });
    expect(canonical?.patch.poll).toEqual(['Yes', 'No']);
    expect(instanceTranslationPatch(native, {
      ...response, poll: [{ id: 34858, options: [{ title: 'Yes' }, { title: 'No' }] },
        { id: 34859, options: [{ title: 'untrusted' }] }],
    })).toBeNull();
    expect(instanceTranslationPatch(native, {
      ...response, poll: { id: Number.MAX_SAFE_INTEGER + 1, options: [] },
    })).toBeNull();
  });

  test('preserves original hashtag, mention and custom emoji identities exactly', () => {
    const social = post({
      rich: undefined, paragraphs: ['Bonjour #bonjour @alice :cat:'],
    });
    const good = { ...response, content: '<p>Hello #bonjour @alice :cat:</p>' };
    expect(instanceTranslationPatch(social, good)).not.toBeNull();
    for (const wrong of ['Hello #hello @alice :cat:',
      'Hello #bonjour @mallory :cat:',
      'Hello #bonjour @alice :dog:',
      'Hello #bonjour :cat:',
      'Hello #bonjour @alice :cat: #new']) {
      expect(instanceTranslationPatch(social, { ...response, content: '<p>' + wrong + '</p>' }))
        .toBeNull();
    }
  });

  test('never rewrites or drops protected code and time nodes', () => {
    const original = post({
      rich: [{ t: 'p', c: [
        { t: 'text', v: 'Voici ' },
        { t: 'code', v: 'console.log(42)' },
        { t: 'time', iso: '2026-11-30T20:00:00Z' },
      ] }],
      paragraphs: ['Voici console.log(42)'],
    });
    expect(instanceTranslationPatch(original,
      { ...response, content: '<p>Hello <code>console.log(43)</code></p>' }))
      .toBeNull();
    expect(instanceTranslationPatch(original,
      { ...response, content: '<p>Hello console.log(42)</p>' }))
      .toBeNull();
  });

  test('no response can invent media captions or reassign poll options', () => {
    const mismatch = instanceTranslationPatch(post(), {
      ...response, poll: { id: 'other', options: [{ title: 'Changed' }] },
    });
    expect(mismatch!.patch.poll).toBeUndefined();
    expect(mismatch!.patch.pollState).toBeUndefined();
    expect(mismatch!.patch).not.toHaveProperty('alt');
  });

  test('empty, oversize and malformed result fail closed', () => {
    expect(instanceTranslationPatch(post(), { ...response, content: '' })).toBeNull();
    expect(instanceTranslationPatch(post(), { ...response, content: 'x'.repeat(20_001) })).toBeNull();
    expect(instanceTranslationPatch(post(), { ...response, content: '<p>🙂️</p>' })).toBeNull();
    expect(instanceTranslationPatch(post(), { content: 'hello', poll: { options: [{ title: 1 }] } })).toBeNull();
  });

  test('instance cloud choice is opt-in, manual, post-bound, and respects privacy', () => {
    const prefs = { ...parseTranslation(null), cloud: 'instance' as const, autoCloud: true };
    const opts = { manual: true, device: false, cloudReady: true, instanceStatus: true };
    expect(engines(post(), prefs, opts)).toEqual(['instance']);
    expect(engines(post({ visibility: undefined }), prefs, opts)).toEqual(['instance']);
    expect(engines(post({ visibility: 'private' }), prefs, opts)).toEqual([]);
    expect(engines(post({ visibility: 'direct' }), prefs, opts)).toEqual([]);
    expect(engines(post(), prefs, { ...opts, instanceStatus: false })).toEqual([]);
    expect(engines(post(), prefs, { ...opts, cloudReady: false })).toEqual([]);
    expect(engines(post(), prefs, { ...opts, cloudReady: false, device: true })).toEqual(['device']);
    expect(engines(post(), prefs, { ...opts, manual: false })).toEqual([]);
    expect(engines(post(), prefs, { ...opts, device: true })).toEqual(['device', 'instance']);
    expect(noEngine(post(), prefs, { device: false, cloudReady: true, instanceStatus: false }))
      .toBe('no-instance-status');
    expect(parseTranslation('{"cloud":"instance"}').cloud).toBe('instance');
    expect(parseTranslation(null).cloud).toBe('none');
  });
});

describe('bounded connected-instance transport', () => {
  const originalFetch = globalThis.fetch;
  beforeEach(resetRateLimitState);
  afterEach(() => { globalThis.fetch = originalFetch; });

  test('instance POST has a fixed host, authenticated form, no redirects, one request', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    globalThis.fetch = mock(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return new Response(JSON.stringify(response), { status: 200 });
    }) as typeof fetch;
    const x = await fedizenTranslateStatus('owner-translation-a', id, 'en');
    expect(x.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://fedizen.net/api/v1/statuses/' + id + '/translate');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.redirect).toBe('manual');
    expect(calls[0].init.cache).toBe('no-store');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer owner-translation-a');
    expect(new URLSearchParams(calls[0].init.body as string).get('lang')).toBe('en');
  });

  test('status ID and language validator reject arbitrary hosts, paths and redirects', async () => {
    await expect(fedizenTranslateStatus('owner', '../admin', 'en')).rejects.toThrow();
    await expect(fedizenTranslateStatus('owner', 'https://bad.example', 'en')).rejects.toThrow();
    await expect(fedizenTranslateStatus('owner', id, 'en\nhttps://bad.example')).rejects.toThrow();
  });

  test('429 installs a cooldown and cannot be retried automatically', async () => {
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls++;
      return new Response('', { status: 429, headers: { 'retry-after': '30' } });
    }) as typeof fetch;
    const a = await fedizenTranslateStatus('owner-limited-instance', id, 'en');
    const b = await fedizenTranslateStatus('owner-limited-instance', id, 'en');
    expect(a.status).toBe(429);
    expect(b.status).toBe(429);
    expect(calls).toBe(1);
  });

  test('provider 403 and redirects return no body', async () => {
    globalThis.fetch = mock(async () =>
      new Response(JSON.stringify({ content: 'do not publish' }), { status: 403 })) as typeof fetch;
    expect((await fedizenTranslateStatus('owner-403-instance', id, 'en')).data).toBeNull();
  });

  test('server checks provider visibility and exact body before and AFTER translation', () => {
    const api = readFileSync('src/lib/translation.functions.ts', 'utf8');
    const h = api.slice(api.indexOf('export const translateWithInstance'));
    expect(h).toContain("sameSession(data.expectedAtlasUserId, context.userId)");
    expect(h).toContain("freshProvider: true");
    expect(h).toContain("if (before.result !== 'verified')");
    expect(h).toContain("if (after.result !== 'verified')");
    expect(h).toContain("translated.status === 403 || translated.status === 404");
    expect(h).toContain("'unsupported-language'");
    expect(h).toContain('proveCurrentPublicTranslation');
    expect(h).toContain('fedizenTranslateStatus(grant.access_token, data.statusId, data.target)');
    expect(h).not.toContain('originUrl');
    const ui = readFileSync('src/components/social/useTranslation.tsx', 'utf8');
    expect(ui).toContain('instanceStatus: !!item.verifyStatusId && manual && !instanceDisabled');
    expect(ui).toContain("queryKey: ['instance-translation-support', user?.id]");
    expect(ui).toContain("instance.data?.status === 'disabled'");
    expect(ui).toContain("cached.engine === 'instance'");
    expect(ui).toContain("candidate?.engine === 'instance'");
    expect(ui).toContain("instanceDisabled ? 'unsupported-instance'");
    expect(ui).toContain("prefs.cloud !== 'instance' && cloudReady");
    expect(ui).toContain('translationPayloadDigest(job.texts)');
    expect(ui).toContain('const { rich: _originalRich, ...base } = post;');
    const desktop = readFileSync('src/components/social/TranslationSettings.tsx', 'utf8');
    const mobile = readFileSync('src/components/f7/TranslationSettings.tsx', 'utf8');
    expect(desktop).toContain("'instance', 'deepl'");
    expect(mobile).toContain("'instance', 'deepl'");
    expect(desktop).toContain("prefs.cloud === 'instance' || !prefs.auto");
    expect(mobile).toContain("prefs.cloud === 'instance' || !prefs.auto");
  });
});
