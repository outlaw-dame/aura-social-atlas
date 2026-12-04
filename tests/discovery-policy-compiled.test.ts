import { describe, expect, test } from 'bun:test';
import { compileDiscoveryModeration, type SpotlightModeration } from '../src/lib/spotlight-curation';

const policy = (overrides: Partial<SpotlightModeration> = {}): SpotlightModeration => ({
  blockedHandles: [], mutedHandles: [], blockedIds: [], mutedIds: [],
  blockedDomains: [], domainCoverage: 'complete', ...overrides,
});
const source = (handle: string, actorUrl: string, id?: string) => ({ handle, actorUrl, id });

describe('compiled discovery moderation', () => {
  test('owner policies do not share decisions and normalize handle blocks', () => {
    const a = compileDiscoveryModeration(policy({ blockedHandles: ['@ALICE@example.org'] }));
    const b = compileDiscoveryModeration(policy());
    const actor = [source('alice@example.org', 'https://example.org/users/alice')];
    expect(a.allowsSources(actor, true)).toBe(false);
    expect(b.allowsSources(actor, true)).toBe(true);
  });
  test('matches exact domains and descendants, not lookalikes', () => {
    const p = compileDiscoveryModeration(policy({ blockedDomains: ['example.org'] }));
    for (const host of ['example.org', 'sub.example.org']) {
      expect(p.allowsSources([source('a@' + host, 'https://' + host + '/a')], true)).toBe(false);
    }
    expect(p.allowsSources([source('a@notexample.org', 'https://notexample.org/a')], true)).toBe(true);
  });
  test('withholds unknown provenance, remote sources without coverage, and muted IDs', () => {
    const p = compileDiscoveryModeration(policy({ domainCoverage: 'unavailable', mutedIds: ['42'] }));
    expect(p.allowsSources([source('a', 'https://fedizen.net/a')], true)).toBe(true);
    expect(p.allowsSources([source('a', 'https://fedizen.net/a', '42')], true)).toBe(false);
    expect(p.allowsSources([source('a', 'https://remote.org/a')], true)).toBe(false);
    expect(p.allowsSources([source('a@remote.org', 'https://remote.org/a')], true)).toBe(false);
    expect(p.allowsSources([source('a', 'https://fedizen.net/a')], false)).toBe(false);
    expect(p.allowsSources([], true)).toBe(false);
  });
  test('rejects every grouped item with even one denied contributor', () => {
    const p = compileDiscoveryModeration(policy({ mutedHandles: ['b@example.org'] }));
    expect(p.allowsSources([source('a', 'https://fedizen.net/a'), source('b@example.org', 'https://example.org/b')], true)).toBe(false);
  });
});
