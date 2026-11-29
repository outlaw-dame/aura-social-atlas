import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { MediaEmbedCard, TWITCH_MIN_WIDTH } from '../src/components/social/MediaEmbed';
import { mediaEmbedFor } from '../src/lib/media-embeds';
import type { PostArticle } from '../src/lib/fedizen-feed';

const article = {
  url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: 'Sample public creator video',
  description: 'A public video preview',
  image: 'https://media.example/thumbnail-with-tracking.jpg',
  authors: [{ name: 'Creator', acct: '@creator@social.example', avatar: 'https://other.example/tracking-avatar.jpg' }],
} as PostArticle;

describe('consent-gated public media previews', () => {
  test('before Play a remote image, favicon, avatar and iframe are never rendered', () => {
    const embed = mediaEmbedFor(article.url, 'atlas.example')!;
    const html = renderToStaticMarkup(<MediaEmbedCard article={article} embed={embed} />);
    expect(html).toContain('Sample public creator video');
    expect(html).not.toMatch(/<(img|iframe)\b/i);
    expect(html).not.toContain('thumbnail-with-tracking');
    expect(html).not.toContain('tracking-avatar');
    expect(html).toContain('atlas-embed-facade');
    expect(html).toContain('Play');
  });

  test('a Twitch card initially has the safe external fallback rather than a too-small iframe', () => {
    const embed = mediaEmbedFor('https://www.twitch.tv/somechannel', 'atlas.example')!;
    const html = renderToStaticMarkup(<MediaEmbedCard
      article={{ url: 'https://www.twitch.tv/somechannel', title: 'Live creator' }} embed={embed} />);
    expect(TWITCH_MIN_WIDTH).toBe(400);
    expect(html).toContain('Open on Twitch');
    expect(html).toContain('at least 400');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('<img');
  });

  test('the playing state is keyed to an exact URL and never persists across a changed source', () => {
    const src = readFileSync('src/components/social/MediaEmbed.tsx', 'utf8');
    expect(src).toContain('const playing = authorizedSrc === embed.src && canInline');
    expect(src).toContain('key={embed.src}');
    expect(src).toContain('claimMedia(owner, () => setAuthorizedSrc(null))');
    expect(src).toContain('localOnly={!playing}');
    expect(src).toContain('observer.disconnect()');
  });
});
