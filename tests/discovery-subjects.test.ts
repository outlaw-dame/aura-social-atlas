import { describe, expect, test } from 'bun:test';
import { articleDiscoverySubject, voiceDiscoverySubject } from '../src/lib/discovery-subjects';
import { compileDiscoveryModeration, type SpotlightModeration } from '../src/lib/spotlight-curation';
import type { BonfireArticle } from '../src/lib/spotlight';
import type { Voice } from '../src/lib/voices';

const policy: SpotlightModeration = { blockedHandles: [], mutedHandles: [], blockedIds: [], mutedIds: [], blockedDomains: [], domainCoverage: 'complete' };
const article: BonfireArticle = { id: 'a', title: 'Title', summary: 'Summary', paragraphs: ['body'], url: 'https://example.org/post', author: 'Ann', handle: 'ann@example.org', authorUrl: 'https://example.org/users/ann', likes: 0, boosts: 0, replies: 0 };
const voice: Voice = { id: 'v', name: 'Ann', handle: '@ann@example.org', network: 'Mastodon', topic: 'Art', bio: 'Artist', url: 'https://example.org/@ann' };
const allowed = (s: ReturnType<typeof articleDiscoverySubject>, p = policy) => compileDiscoveryModeration(p).allowsSources(s.sources, s.sourceComplete);

describe('discovery source adapters', () => {
  test('article author evidence must agree and verified coauthors cannot bypass moderation', () => {
    expect(allowed(articleDiscoverySubject(article))).toBe(true);
    expect(allowed(articleDiscoverySubject({ ...article, handle: 'ann' }))).toBe(false);
    expect(allowed(articleDiscoverySubject({ ...article, authorUrl: 'https://other.org/ann' }))).toBe(false);
    const coauthor = { name: 'Bob', acct: '@bob@other.org', url: 'https://other.org/actor', verifiedBy: 'fedizen' as const };
    const s = articleDiscoverySubject({ ...article, authors: [coauthor] });
    expect(allowed(s)).toBe(true);
    expect(allowed(s, { ...policy, blockedHandles: ['bob@other.org'] })).toBe(false);
    expect(allowed(s, { ...policy, blockedDomains: ['other.org'] })).toBe(false);
  });
  test('creator provenance is canonical evidence, not the catalog URL', () => {
    const date = '2026-12-04T12:00:00Z';
    expect(allowed(voiceDiscoverySubject(voice, { date, actorId: null }))).toBe(false);
    expect(allowed(voiceDiscoverySubject(voice, undefined))).toBe(false);
    expect(allowed(voiceDiscoverySubject(voice, { date, actorId: 'https://other.org/actor' }))).toBe(false);
    const s = voiceDiscoverySubject(voice, { date, actorId: 'https://example.org/users/ann' });
    expect(allowed(s)).toBe(true);
    expect(allowed(s, { ...policy, mutedHandles: ['ann@example.org'] })).toBe(false);
  });
});
