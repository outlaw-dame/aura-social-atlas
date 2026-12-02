import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { hiddenAccounts, keepItem } from '../src/components/social/useVisibleItems';

const src = (f: string) => readFileSync(f, 'utf8');

describe('lists from outside the timelines read as posts do', () => {
  test('blocked and muted people are matched however the handle is written', () => {
    const people = hiddenAccounts(['@ann', 'Bob@Example.social', '@carol@fedizen.net', 'not a handle']);
    expect([...people].sort()).toEqual(['ann@fedizen.net', 'bob@example.social', 'carol@fedizen.net']);
    expect(keepItem({ id: 'v1', paragraphs: ['x'], handle: 'ann@fedizen.net' }, new Set(), people)).toBe(false);
    expect(keepItem({ id: 'v2', paragraphs: ['x'], handle: '@BOB@example.social' }, new Set(), people)).toBe(false);
    expect(keepItem({ id: 'v3', paragraphs: ['x'], handle: '@dan@example.social' }, new Set(), people)).toBe(true);
    expect(keepItem({ id: 'v4', paragraphs: ['x'] }, new Set(), people)).toBe(true);
  });

  test('anything a hiding or warning filter (or a blocked server) matched is left out', () => {
    expect(keepItem({ id: 'voice:1', paragraphs: ['x'], handle: '@dan@example.social' }, new Set(['voice:1']), new Set())).toBe(false);
  });

  test('Voices to know, Articles (desktop and phone) and relay discovery go through it', () => {
    const voices = src('src/components/social/VoicesToKnow.tsx');
    expect(voices).toContain('const all = useVisibleItems(eligible, voiceSubject);');
    expect(voices).toContain('paragraphs: [v.name, v.topic, v.bio]');
    const articles = src('src/components/social/RecentArticles.tsx');
    expect(articles).toContain('const all = useVisibleItems(loaded, articleSubject);');
    expect(articles).toContain('paragraphs: [a.title, a.summary, ...a.paragraphs]');
    expect(src('src/components/f7/FedizenMobile.tsx')).toContain("useArticles } from '@/components/social/RecentArticles'");
    const relay = src('src/components/social/GatewayDiscovery.tsx');
    expect(relay).toContain('const shown = useVisibleItems(items, relaySubject);');
    expect(relay).toContain('{shown.map(item => {');
    const hook = src('src/components/social/useVisibleItems.ts');
    expect(hook).toContain('useFilteredOut(subjects, place)');
    expect(hook).toContain('useFedizenBlocks()');
    expect(hook).toContain('useMutes()');
  });
});
