import { describe, expect, it } from 'bun:test';
import {
  combineSpotlight, fromFederatedLinkCards, fromFederatedVideos, fromMastodonLinks, spotlightUrlKey,
  type SpotlightItem,
} from '../src/lib/spotlight';
import { fetchFixedFedizenJson } from '../src/lib/spotlight-federated.server';

const item = (url: string, id: string): SpotlightItem => ({
  id, source: 'Bonfire', url, title: id, description: '', provider: 'example.org',
});

describe('Spotlight instance scope and honest ranking signals', () => {
  it('attributes trends to the serving Bonfire instance, never mastodon.social', () => {
    const result = fromMastodonLinks([{
      url: 'https://example.org/article', title: 'Article', history: [{ uses: '3' }],
      authors: [{ name: 'Writer', account: { acct: 'writer', url: 'https://fedizen.net/@writer' } }],
    }], { source: 'Bonfire', observedBy: 'fedizen.net' });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      source: 'Bonfire', observedBy: 'fedizen.net', kind: 'link',
      reason: 'trending', shares: 3,
    });
    expect(result[0].authorAccount?.acct).toBe('@writer@fedizen.net');
  });

  it('does not infer unique talkers from Bonfire synthetic history', () => {
    const result = fromMastodonLinks([{
      url: 'https://example.org/news', title: 'News',
      history: [{ uses: '5' }, { uses: '-2' }, { uses: 'bad' }],
    }], { source: 'Bonfire' });
    expect(result[0].shares).toBe(5);
    expect(result[0]).not.toHaveProperty('uniquePeople');
  });

  it('discards malformed or unsafe preview cards without crashing', () => {
    const result = fromMastodonLinks([
      null, false, { url: 'https://example.org/ok', title: 'OK', authors: 'not-array', history: 'bad' },
      { url: 'http://localhost/private', title: 'No' },
      { url: 'https://example.org/missing' }, { title: 'No URL' },
    ] as never, { source: 'Bonfire' });
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe('OK');
  });

  it('does not infer podcasts from generic attached media or keywords', () => {
    const result = fromFederatedVideos([
      { id: 'audio', url: 'https://fedizen.net/post/audio', visibility: 'public',
        content: 'My podcast', media_attachments: [{ type: 'audio', url: 'https://cdn.example.org/audio.mp3' }] },
      { id: 'video', url: 'https://fedizen.net/post/video', visibility: 'public',
        content: 'A video', media_attachments: [{ type: 'video', url: 'https://cdn.example.org/video.mp4', preview_url: 'https://cdn.example.org/poster.jpg' }] },
      { id: 'private', url: 'https://fedizen.net/post/private', visibility: 'private',
        content: 'Hidden', media_attachments: [{ type: 'video', url: 'https://cdn.example.org/secret.mp4' }] },
      { id: 'direct', url: 'https://fedizen.net/post/direct', visibility: 'direct',
        content: 'Hidden', media_attachments: [{ type: 'video', url: 'https://cdn.example.org/secret.mp4' }] },
      { id: 'cw', url: 'https://fedizen.net/post/cw', visibility: 'public',
        spoiler_text: 'Sensitive', content: 'Hidden', media_attachments: [{ type: 'video', url: 'https://cdn.example.org/cw.mp4' }] },
      { id: 'sensitive', url: 'https://fedizen.net/post/sensitive', visibility: 'public',
        sensitive: true, content: 'Hidden', media_attachments: [{ type: 'video', url: 'https://cdn.example.org/sensitive.mp4' }] },
      { id: 'opt-out', url: 'https://fedizen.net/post/opt-out', visibility: 'public',
        account: { discoverable: false }, content: 'Public but not discoverable',
        media_attachments: [{ type: 'video', url: 'https://cdn.example.org/opt-out.mp4' }] },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ kind: 'video', reason: 'recent', observedBy: 'fedizen.net' });
    expect(result[0].url).toBe('https://fedizen.net/post/video');
  });

  it('discovers explicit video files when Bonfire labels Loops/PeerTube media unknown', () => {
    const actor = { acct: 'creator@loops.example.org', uri: 'https://loops.example.org/ap/users/123', discoverable: true };
    const post = (id: string, attachment: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      id, url: `https://fedizen.net/post/${id}`, visibility: 'public', content: 'A public short',
      account: actor, media_attachments: [attachment], ...extra,
    });
    const result = fromFederatedVideos([
      post('loops', { type: 'unknown', url: 'https://loops.example.org/storage/video/clip.mp4', preview_url: 'https://loops.example.org/storage/thumb.jpg' }),
      post('peertube', { type: 'unknown', remote_url: 'https://tube.example.org/static/streaming/master.m3u8' }),
      post('opaque', { type: 'unknown', url: 'https://media.example.org/file?kind=mp4' }),
      post('picture', { type: 'image', url: 'https://cdn.example.org/clip.mp4' }),
      post('private', { type: 'unknown', url: 'https://cdn.example.org/private.mp4' }, { visibility: 'private' }),
      post('warned', { type: 'unknown', url: 'https://cdn.example.org/warned.mp4' }, { spoiler_text: 'CW' }),
    ]);
    expect(result.map(v => v.url)).toEqual(['https://fedizen.net/post/loops', 'https://fedizen.net/post/peertube']);
    expect(result.every(v => v.sourceComplete && v.kind === 'video' && v.reason === 'recent')).toBe(true);
    expect(result[0].image).toBe('https://loops.example.org/storage/thumb.jpg');
  });

  it('discovers only quality-gated and genuinely PUBLIC link previews from the sampled federation', () => {
    const card = { url: 'https://example.org/story?utm_source=one', title: 'A substantive report',
      description: 'A documented example report that people are discussing across multiple posts.',
      image: 'https://example.org/cover.jpg', provider_name: 'Example Journal' };
    const status = (id: string, extra: Record<string, unknown> = {}) => ({
      id, visibility: 'public', card, account: { discoverable: true }, reblogs_count: 1,
      replies_count: 1, favourites_count: 2, ...extra,
    });
    const result = fromFederatedLinkCards([
      status('one'), status('two', { card: { ...card, url: 'https://example.org/story' } }),
      status('one'), // duplicate post ID never counts twice
      status('private', { visibility: 'private', card: { ...card, url: 'https://example.org/private' } }),
      status('opt-out', { account: { discoverable: false }, card: { ...card, url: 'https://example.org/hidden' } }),
      status('cw', { spoiler_text: 'Graphic', card: { ...card, url: 'https://example.org/cw' } }),
      status('zero', { card: { ...card, url: 'https://example.org/zero' },
        reblogs_count: 0, replies_count: 0, favourites_count: 0 }),
      status('incomplete', { card: { url: 'https://example.org/none', title: 'Bad' } }),
    ]);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ kind: 'link', reason: 'recent', shares: 2, observedBy: 'fedizen.net' });
    expect(result[0].url).toContain('example.org/story');
    expect(result[1]).toMatchObject({ kind: 'link', reason: 'recent', shares: 1 });
    expect(result[1].url).toBe('https://example.org/zero');
  });

  it('includes single-source, zero-engagement public links but not private or opted-out posts', () => {
    const preview = {
      title: 'Single public article worth reading',
      description: 'A useful description long enough to qualify without an engagement count.',
      url: 'https://example.org/solo',
    };
    const make = (id: string, extra: Record<string, unknown> = {}) => ({
      id, visibility: 'public', card: preview,
      account: { acct: 'reader', url: 'https://fedizen.net/@reader', discoverable: true },
      reblogs_count: 0, favourites_count: 0, replies_count: 0, ...extra,
    });
    const result = fromFederatedLinkCards([
      make('solo'), make('private', { visibility: 'private', card: { ...preview, url: 'https://example.org/private' } }),
      make('hidden', { account: { acct: 'reader', url: 'https://fedizen.net/@reader', discoverable: false }, card: { ...preview, url: 'https://example.org/hidden' } }),
    ]);
    expect(result.map(x => x.url)).toEqual(['https://example.org/solo']);
    expect(result[0]).toMatchObject({ shares: 1, reason: 'recent', sourceComplete: true });
  });

  it('deduplicates safe tracking aliases but preserves meaningful query arguments', () => {
    expect(spotlightUrlKey('https://example.org/post?ref=article&utm_source=atlas#comments'))
      .toBe(spotlightUrlKey('https://example.org/post?ref=article'));
    expect(spotlightUrlKey('https://example.org/post?ref=other')).not.toBe(spotlightUrlKey('https://example.org/post?ref=article'));
    expect(spotlightUrlKey('http://example.org/post')).toBeNull();
    expect(combineSpotlight(
      [item('https://example.org/post?utm_source=one', 'trending')],
      [item('https://example.org/post', 'recent'), item('https://example.org/other', 'other')],
    ).map(x => x.id)).toEqual(['trending', 'other']);
  });
});

describe('bounded Fedizen public REST transport', () => {
  it('uses only fixed Fedizen paths without credentials or redirects', async () => {
    let called = 0;
    const mock: typeof fetch = async (url, init) => {
      called++;
      expect(url).toBe('https://fedizen.net/api/v1/trends/links?limit=12');
      expect(init?.credentials).toBe('omit');
      expect(init?.redirect).toBe('manual');
      expect(JSON.stringify(init?.headers)).not.toContain('authorization');
      return Response.json([{ url: 'https://example.org/article' }]);
    };
    expect(await fetchFixedFedizenJson('trends', mock)).toHaveLength(1);
    expect(called).toBe(1);
  });

  it('rejects HTTP redirects, wrong content types, huge bodies and non-array shapes', async () => {
    const make = (response: Response): typeof fetch => async () => response;
    expect(await fetchFixedFedizenJson('trends', make(new Response('redirect', { status: 302, headers: { location: 'https://attacker.example' } })))).toEqual([]);
    expect(await fetchFixedFedizenJson('trends', make(new Response('html', { headers: { 'content-type': 'text/html' } })))).toEqual([]);
    expect(await fetchFixedFedizenJson('trends', make(Response.json({ items: [] })))).toEqual([]);
    expect(await fetchFixedFedizenJson('trends', make(new Response('x', { headers: { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024) } })))).toEqual([]);
    expect(await fetchFixedFedizenJson('trends', make(Response.json(['x'.repeat(1024 * 1024 + 20)])))).toEqual([]);
  });

  it('never enables anonymous federated public reads in a shared cache', async () => {
    let requests = 0;
    const mock: typeof fetch = async () => { requests++; return Response.json([]); };
    expect(await fetchFixedFedizenJson('federated' as never, mock)).toEqual([]);
    expect(requests).toBe(0);
  });
});
