import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { hiddenFrom, keepItem, verifiedDiscoverySubjectAllowed, compileVerifiedDiscoveryPolicy, strictDiscoveryEnabled, uniqueVerifiedSubjects } from '../src/components/social/useVisibleItems';
import { hiddenAccountsOf } from '../src/lib/spotlight-curation';
import { readSpotlightModeration } from '../src/lib/spotlight-moderation.server';

const src = (f: string) => readFileSync(f, 'utf8');
const account = (n: number, host = 'example.social') => ({ id: `a${n}`, acct: `user${n}@${host}` });

describe('everyone you block or mute: the complete lists', () => {
  test('more than 80 blocks and mutes: every page is read, all of them hide', async () => {
    const blocks = Array.from({ length: 205 }, (_, i) => account(i));
    const mutes = Array.from({ length: 90 }, (_, i) => account(1000 + i, 'fedizen.net'));
    const pageOf = (all: typeof blocks, path: string) => {
      const from = Number(/max_id=a?(\d+)/.exec(path)?.[1] ?? -1) + 1;
      const start = all.findIndex(a => Number(a.id.slice(1)) >= from);
      const data = all.slice(start < 0 ? all.length : start, (start < 0 ? all.length : start) + 80);
      const last = data[data.length - 1];
      return { status: 200, data, ...(last && last !== all[all.length - 1] ? { next: last.id } : {}) };
    };
    const policy = await readSpotlightModeration(async path => pageOf(path.includes('/blocks') ? blocks : mutes, path));
    expect(policy).not.toBeNull();
    const hidden = hiddenAccountsOf(policy!);
    expect(hidden).toHaveLength(295);
    expect(hidden).toContain('user204@example.social'); // on the third page
    expect(hidden).toContain('user1089@fedizen.net');
  });

  test('a list that can’t be read to the end is no list: callers fail closed', async () => {
    const policy = await readSpotlightModeration(async path => (path.includes('max_id') ? { status: 429, data: [] } : { status: 200, data: [account(1)], next: 'a1' }));
    expect(policy).toBeNull();
  });

  test('handles compare however they’re written; repeats removed', () => {
    expect(hiddenAccountsOf({ blockedHandles: ['ann', '@Bob@Example.social', 'not a handle'], mutedHandles: ['ann@fedizen.net'] }))
      .toEqual(['ann@fedizen.net', 'bob@example.social']);
  });
});

describe('what a list shows while the lists are read', () => {
  test('signed out or without Fedizen: no one to hide; otherwise nothing until known', () => {
    expect(hiddenFrom(false, undefined, false).status).toBe('ready');
    expect(hiddenFrom(true, { state: 'not-connected' }, false).status).toBe('ready');
    expect(hiddenFrom(true, undefined, false).status).toBe('checking');
    expect(hiddenFrom(true, { state: 'unavailable' }, false).status).toBe('unavailable');
    expect(hiddenFrom(true, { state: 'ready', accounts: ['a@b.c'] }, true).status).toBe('unavailable');
    expect([...hiddenFrom(true, { state: 'ready', accounts: ['a@b.c'] }, false).people]).toEqual(['a@b.c']);
  });

  test('blocked or muted authors and filtered items are left out', () => {
    const people = new Set(['ann@fedizen.net', 'bob@example.social']);
    expect(keepItem({ id: 'v1', paragraphs: ['x'], handle: '@ann' }, new Set(), people)).toBe(false);
    expect(keepItem({ id: 'v2', paragraphs: ['x'], handle: '@BOB@example.social' }, new Set(), people)).toBe(false);
    expect(keepItem({ id: 'v3', paragraphs: ['x'], handle: '@dan@example.social' }, new Set(), people)).toBe(true);
    expect(keepItem({ id: 'v4', paragraphs: ['x'] }, new Set(), people)).toBe(true);
    expect(keepItem({ id: 'v5', paragraphs: ['x'], handle: '@dan@example.social' }, new Set(['v5']), people)).toBe(false);
  });
});

describe('wiring', () => {
  test('the server reads the lists as Spotlight does, shared with it, and never answers with superseded ones', () => {
    const f = src('src/lib/spotlight.functions.ts');
    const at = f.indexOf('export const getHiddenAccounts');
    const route = f.slice(at, f.indexOf('\n  });', at));
    expect(route).toContain('ownerPersonalRead<HiddenAccounts>');
    expect(route).toContain('readDiscoveryOwnerPolicy(context.userId, connected)');
    expect(route).toContain("if (!snapshot || !snapshot.isCurrent()) return { state: 'unavailable' };");
    const helper = src('src/lib/discovery-owner-policy.server.ts');
    expect(helper).toContain('cachedModeration(scope, () => readSpotlightModeration(');
    expect(helper).toContain('requireCompleteModeration: true');
    expect(helper).toContain('isCurrentModeration(scope, rest)');
    expect(helper).not.toContain('/api/v1/timelines/');
    expect(src('device-lab/src/server/handlers.ts')).toContain('getHiddenAccounts:');
  });

  test('every block or mute through Atlas drops the lists read before it; so does disconnecting Fedizen', () => {
    const cache = src('src/components/social/originRepliesCache.ts');
    expect(cache).toContain('await Promise.all([viewer, revokeHiddenAccounts(qc, userId), withdrawDiscoveryCheckpoint(userId)]);');
    const disconnect = cache.slice(cache.indexOf('export async function withdrawDiscoveryGrant'), cache.indexOf('async function withdrawDiscoveryCheckpoint'));
    expect(disconnect).toContain('await withdrawDiscoveryCheckpoint(userId);');
    expect(cache).toContain('await clearDiscoveryCheckpoint(userId);');
    expect(cache).toContain('await Promise.all([replies, discovery]);');
    for (const f of ['useFedizenLibrary.ts', 'useOwnPosts.ts', 'useBlockedServers.ts', 'useServerBlock.ts'])
      expect(src(`src/components/social/${f}`)).toContain('revokeOriginReplies(qc,');
    expect(src('src/components/social/useFedizen.ts')).toContain("['fedizen-hidden-accounts', id]");
  });

  test('Voices to know, Articles (desktop and phone) and relay discovery go through it and wait for the lists', () => {
    const voices = src('src/components/social/VoicesToKnow.tsx');
    expect(voices).toContain('const moderation = useVisibleItems(eligible, voiceSubject);');
    expect(voices).toContain("moderation.status !== 'ready' || eligibleInCategory");
    expect(src('src/components/f7/Discover.tsx')).toContain("v.moderationStatus === 'unavailable'");
    const articles = src('src/components/social/RecentArticles.tsx');
    expect(articles).toContain('const visible = useVisibleItems(loaded, articleSubject,'public','rollout',active);');
    expect(src('src/lib/discovery-subjects.ts')).toContain('paragraphs: [a.title, a.summary, ...a.paragraphs]');
    expect(src('src/components/f7/FedizenMobile.tsx')).toContain("a$.moderation === 'unavailable'");
    const relay = src('src/components/social/GatewayDiscovery.tsx');
    expect(relay).toContain('const visible = useVerifiedDiscoveryItems(items, relaySubject);');
    expect(relay).toContain('{shown.map(item => {');
    const hook = src('src/components/social/useVisibleItems.ts');
    expect(hook).toContain("if (status !== 'ready') return [] as T[];");
    expect(hook).not.toContain('useFedizenBlocks');
  });
});

describe('strict discovery owner policy', () => {
  const policy = { blockedHandles: [], mutedHandles: [], blockedIds: [], mutedIds: [], blockedDomains: [], domainCoverage: 'complete' as const };
  const subject = { id: 'relay:one', paragraphs: ['public'], sourceComplete: true, sources: [{ handle: 'ann@example.org', actorUrl: 'https://example.org/actor' }] };
  test('missing, incomplete or mismatched provenance cannot authorize a remote candidate', () => {
    expect(verifiedDiscoverySubjectAllowed(subject, undefined)).toBe(false);
    expect(verifiedDiscoverySubjectAllowed(subject, { ...policy, domainCoverage: 'unavailable' })).toBe(false);
    expect(verifiedDiscoverySubjectAllowed({ ...subject, sources: [{ handle: 'ann@fedizen.net', actorUrl: 'https://fedizen.net/actor' }] }, { ...policy, domainCoverage: 'unavailable' })).toBe(false);
    expect(verifiedDiscoverySubjectAllowed({ ...subject, sourceComplete: false }, policy)).toBe(false);
    expect(verifiedDiscoverySubjectAllowed({ ...subject, sources: [{ handle: 'ann@example.org', actorUrl: 'https://other.org/actor' }] }, policy)).toBe(false);
  });
  test('complete owner policy rejects account and instance blocks and permits eligible sources', () => {
    expect(verifiedDiscoverySubjectAllowed(subject, policy)).toBe(true);
    expect(verifiedDiscoverySubjectAllowed(subject, { ...policy, mutedHandles: ['ann@example.org'] })).toBe(false);
    expect(verifiedDiscoverySubjectAllowed(subject, { ...policy, blockedDomains: ['example.org'] })).toBe(false);
  });
});

describe('shared discovery policy integration', () => {
  test('compiled relay rules are independent for each policy and reject incomplete coverage', () => {
    const empty = { blockedHandles: [], mutedHandles: [], blockedIds: [], mutedIds: [], blockedDomains: [], domainCoverage: 'complete' as const };
    const subject = { id: 'relay:1', paragraphs: ['public'], sourceComplete: true, sources: [{ handle: 'ann@example.org', actorUrl: 'https://example.org/actor' }] };
    const allow = compileVerifiedDiscoveryPolicy(empty);
    const deny = compileVerifiedDiscoveryPolicy({ ...empty, blockedDomains: ['example.org'] });
    expect(allow(subject)).toBe(true);
    expect(deny(subject)).toBe(false);
    expect(allow(subject)).toBe(true);
    expect(compileVerifiedDiscoveryPolicy({ ...empty, domainCoverage: 'unavailable' })(subject)).toBe(false);
    expect(compileVerifiedDiscoveryPolicy(undefined)(subject)).toBe(false);
  });
  test('Spotlight and the hidden-accounts endpoint use one owner policy reader, with publication rechecks', () => {
    const functions = src('src/lib/spotlight.functions.ts');
    const route = functions.slice(functions.indexOf('export const getViewerSpotlight'));
    expect(route).toContain('ownerPersonalRead(context.userId, connected');
    expect(route).toContain('readDiscoveryOwnerPolicy(context.userId, connected)');
    expect(route.match(/snapshot\.isCurrent\(\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(route).not.toContain('cachedModeration(');
    expect(route).toContain('compileDiscoveryModeration(moderation)');
    expect(src('src/components/social/useVisibleItems.ts')).toContain('useMemo(() => compileVerifiedDiscoveryPolicy(hidden.policy), [hidden.policy])');
  });
});

describe('strict discovery rollout', () => {
  test('strict relay never falls back; article and voice rollout is explicit and public signed-out views remain public', () => {
    expect(strictDiscoveryEnabled('strict', false, undefined)).toBe(true);
    expect(strictDiscoveryEnabled('rollout', false, 'enabled')).toBe(false);
    expect(strictDiscoveryEnabled('rollout', true, undefined)).toBe(false);
    expect(strictDiscoveryEnabled('rollout', true, 'enabled')).toBe(true);
  });
  test('ambiguous IDs never share another candidate’s moderation decision', () => {
    const s = { id: 'duplicate', paragraphs: ['public'], sources: [{ handle: 'ann@example.org', actorUrl: 'https://example.org/actor' }], sourceComplete: true };
    expect(uniqueVerifiedSubjects([s, { ...s, sourceComplete: false }, { ...s, id: 'unique' }], x => x.sourceComplete).map(x => x.id)).toEqual(['unique']);
  });
});
