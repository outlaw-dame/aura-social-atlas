import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

describe('article reader snapshot contract', () => {
  test('renders content and actions from the same currently visible article', () => {
    const source = readFileSync('src/components/social/RecentArticles.tsx', 'utf8');
    expect(source).toContain("a$.moderation === 'ready' ? a$.articles.find(a => a.id === open.id && a.url === open.url)");
    const start = source.indexOf('{active && <div');
    expect(start).toBeGreaterThan(0);
    const reader = source.slice(start);
    expect(reader).not.toMatch(/\bopen\./);
    for (const field of ['title', 'paragraphs', 'authors', 'authorUrl', 'avatar', 'image', 'origin', 'url']) expect(reader).toContain(`active.${field}`);
    expect(reader).toContain('article={active}');
  });
});
