import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { isRecentVoiceActivity, recentlyActiveVoices, spreadVoiceCategories, voiceDatesFromEvidence, VOICE_WINDOW_MS } from '../src/lib/voice-recency';
import { checkVoiceActivity, checkVoiceActivityEvidence, recentMastodonPublicDate, recentOutboxPublicDate, _clearVoiceActivityCache, limitedVoiceActivity } from '../src/lib/voice-activity.server';
import { directoryCreativeVoices } from '../src/lib/voices-curated-directories';
import type { Voice } from '../src/lib/voices';

const NOW = Date.parse('2026-11-29T15:00:00.000Z');
const iso = (delta: number) => new Date(NOW + delta).toISOString();
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const acct = { id: '42', username: 'artist', acct: 'artist', url: 'https://mastodon.social/@artist', uri: 'https://mastodon.social/users/artist' };
const status = (created_at: string, opts: Record<string, unknown> = {}) => ({
  created_at, visibility: 'public', account: { id: '42' },
  uri: 'https://mastodon.social/users/artist/statuses/7',
  ...opts,
});
const json = (value: unknown, contentType = 'application/json') =>
  new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': contentType } });
const dns = async () => ['8.8.8.8'];
afterEach(_clearVoiceActivityCache);

const deferredActivity = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
};

describe('public Voices origin request admission', () => {
  test('a queued activity check owns its released permit before a new request can take it', async () => {
    const firstHold = deferredActivity();
    const remainingHold = deferredActivity();
    const arrival = deferredActivity();
    let executing = 0;
    let peak = 0;
    const run = (wait: Promise<void>, started?: () => void) => limitedVoiceActivity(async () => {
      executing++;
      peak = Math.max(peak, executing);
      started?.();
      try { await wait; return true; }
      finally { executing--; }
    });

    const initial = Array.from({ length: 8 }, (_, i) =>
      run(i === 0 ? firstHold.promise : remainingHold.promise));
    expect(executing).toBe(8);

    const queued = run(remainingHold.promise);
    let lateStarted = false;
    let late!: Promise<boolean | undefined>;
    // Register this completion callback after the first check's await.
    // The extra microtask arrives *after* its permit is handed off, but
    // *before* the waiting check resumes. The old decrement-then-wake
    // implementation started both checks and reached nine concurrent.
    firstHold.promise.then(() => queueMicrotask(() => {
      late = run(remainingHold.promise, () => { lateStarted = true; });
      arrival.resolve();
    }));
    firstHold.resolve();
    await arrival.promise;
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(executing).toBe(8);
    expect(peak).toBe(8);
    expect(lateStarted).toBe(false);

    remainingHold.resolve();
    expect(await Promise.all([...initial, queued, late])).toEqual(Array(10).fill(true));
    expect(executing).toBe(0);
  });

  test('40 queued checks are the hard upper bound and overload never calls the origin', async () => {
    const hold = deferredActivity();
    let called = 0;
    const work = () => limitedVoiceActivity(async () => { called++; await hold.promise; return true; });
    const active = Array.from({ length: 8 }, work);
    const waiting = Array.from({ length: 40 }, work);
    expect(called).toBe(8);
    const refused = await limitedVoiceActivity(async () => { called++; return true; });
    expect(refused).toBeUndefined();
    expect(called).toBe(8);
    hold.resolve();
    const results = await Promise.all([...active, ...waiting]);
    expect(results).toEqual(Array(48).fill(true));
    expect(called).toBe(48);
    expect(await limitedVoiceActivity(async () => 'recovered')).toBe('recovered');
  });
});

describe('rolling public-activity rule (never a build-time cutoff)', () => {
  test('45*24 hours inclusive, expiration on the next minute and the next day', () => {
    const edge = iso(-VOICE_WINDOW_MS);
    expect(isRecentVoiceActivity(edge, NOW)).toBe(true);
    expect(isRecentVoiceActivity(edge, NOW + 60_000)).toBe(false);
    expect(isRecentVoiceActivity(edge, NOW + 86_400_000)).toBe(false);
    expect(isRecentVoiceActivity(iso(-44 * 86_400_000), NOW)).toBe(true);
  });
  test('unknown, invalid or forged dates cannot qualify', () => {
    for (const bad of [null, undefined, '', 'yesterday', '2026-11-01', '2026-11-29T00:00:00',
      '2025-11-29T00:00:00Z', 'garbage', 123]) {
      expect(isRecentVoiceActivity(bad, NOW)).toBe(false);
    }
    expect(isRecentVoiceActivity(iso(6 * 60_000), NOW)).toBe(false);
  });
  test('no cached date survives the rolling check, and category ordering is balanced', () => {
    const v = (handle: string, category: Voice['category']): Voice => ({
      id: handle, name: handle, handle, network: 'Mastodon', topic: '', bio: '', url: 'https://mastodon.social',
      category,
    });
    const voices = [v('@a@mastodon.social', 'popular'), v('@b@mastodon.social', 'popular'),
      v('@c@mastodon.social', 'writer'), v('@d@mastodon.social', 'video')];
    const dates = { 'a@mastodon.social': iso(-2 * 86_400_000), 'b@mastodon.social': iso(-46 * 86_400_000),
      'c@mastodon.social': null, 'd@mastodon.social': iso(-42 * 86_400_000) };
    expect(recentlyActiveVoices(voices, dates, NOW).map(x => x.id))
      .toEqual(['@a@mastodon.social', '@d@mastodon.social']);
    expect(recentlyActiveVoices(voices, dates, NOW + 5 * 86_400_000).map(x => x.id))
      .toEqual(['@a@mastodon.social']);
    expect(spreadVoiceCategories(voices).map(x => x.id))
      .toEqual(['@a@mastodon.social', '@c@mastodon.social', '@d@mastodon.social', '@b@mastodon.social']);
  });
});

describe('public origin verification and hostile data rejection', () => {
  test('requires exact own account, public authored status, and no boost', () => {
    const valid = iso(-7 * 86_400_000);
    expect(recentMastodonPublicDate(acct, [status(valid)], 'artist', 'mastodon.social', NOW)).toBe(valid);
    expect(recentMastodonPublicDate({ ...acct, acct: 'other' }, [status(valid)], 'artist', 'mastodon.social', NOW)).toBeNull();
    expect(recentMastodonPublicDate({ ...acct, uri: 'https://evil.example/users/artist', url: 'https://evil.example/@artist' }, [status(valid)], 'artist', 'mastodon.social', NOW)).toBeNull();
    expect(recentMastodonPublicDate(acct, [status(valid, { visibility: 'unlisted' })], 'artist', 'mastodon.social', NOW)).toBeNull();
    expect(recentMastodonPublicDate(acct, [status(valid, { visibility: 'private' })], 'artist', 'mastodon.social', NOW)).toBeNull();
    expect(recentMastodonPublicDate(acct, [status(valid, { reblog: { id: 'boost' } })], 'artist', 'mastodon.social', NOW)).toBeNull();
    expect(recentMastodonPublicDate(acct, [status(valid, { account: { id: '43' } })], 'artist', 'mastodon.social', NOW)).toBeNull();
    expect(recentMastodonPublicDate(acct, [status(valid, { uri: 'https://other.example/status/1' })], 'artist', 'mastodon.social', NOW)).toBeNull();
    expect(recentMastodonPublicDate(acct, [status(iso(360000))], 'artist', 'mastodon.social', NOW)).toBeNull();
  });
  test('AP outboxes accept only PUBLIC Create by the same actor and own-origin object', () => {
    const actor = 'https://mastodon.social/users/artist';
    const published = iso(-2 * 86400_000);
    const creation = { type: 'Create', actor, to: [PUBLIC],
      object: { type: 'Note', id: 'https://mastodon.social/users/artist/statuses/1', attributedTo: actor, to: [PUBLIC], published } };
    expect(recentOutboxPublicDate({ orderedItems: [creation] }, actor, NOW)).toBe(published);
    expect(recentOutboxPublicDate({ orderedItems: [{ ...creation, actor: 'https://evil.example/actor' }] }, actor, NOW)).toBeNull();
    expect(recentOutboxPublicDate({ orderedItems: [{ ...creation, type: 'Announce' }] }, actor, NOW)).toBeNull();
    expect(recentOutboxPublicDate({ orderedItems: [{ ...creation, to: [] }] }, actor, NOW)).toBeNull();
    // Public in cc is 'unlisted'; it must never establish active eligibility.
    const unlisted = { ...creation, to: ['https://mastodon.social/users/artist/followers'], cc: [PUBLIC],
      object: { ...creation.object, to: ['https://mastodon.social/users/artist/followers'], cc: [PUBLIC] } };
    expect(recentOutboxPublicDate({ orderedItems: [unlisted] }, actor, NOW)).toBeNull();
    expect(recentOutboxPublicDate({ orderedItems: [{ ...creation, object: { ...creation.object, attributedTo: 'https://evil.example/users/x' } }] }, actor, NOW)).toBeNull();
    expect(recentOutboxPublicDate({ orderedItems: [{ ...creation, object: { ...creation.object, type: 'Like' } }] }, actor, NOW)).toBeNull();
    expect(recentOutboxPublicDate({ orderedItems: [{ ...creation, object: { ...creation.object, id: 'https://evil.example/post' } }] }, actor, NOW)).toBeNull();
  });
  test('public, owner-verified ActivityPub outbox works; locked and opted-out actors cannot qualify', async () => {
    const id = 'https://mastodon.social/users/artist';
    const published = iso(-4 * 86400_000);
    const note = { id: `${id}/statuses/21`, type: 'Note', attributedTo: id, to: [PUBLIC], published };
    const create = { type: 'Create', actor: id, to: [PUBLIC], object: note };
    const makeFetcher = (actorFlags: Record<string, unknown> = {}) => (async (url: string) => {
      const path = String(url);
      if (path.includes('/.well-known/webfinger?')) return json({
        subject: 'acct:artist@mastodon.social',
        links: [{ rel: 'self', type: 'application/activity+json', href: id }],
      }, 'application/jrd+json');
      if (path === id) return json({ type: 'Person', id, outbox: `${id}/outbox`, ...actorFlags }, 'application/activity+json');
      if (path === `${id}/outbox`) return json({ type: 'OrderedCollection', orderedItems: [create] }, 'application/activity+json');
      return new Response('missing', { status: 404 });
    }) as typeof fetch;
    expect(await checkVoiceActivity('@artist@mastodon.social', makeFetcher(), dns, NOW, true)).toBe(published);
    expect(await checkVoiceActivityEvidence('@artist@mastodon.social', makeFetcher(), dns, NOW, true)).toEqual({ date: published, actorId: id });
    expect(await checkVoiceActivity('@artist@mastodon.social', makeFetcher({ manuallyApprovesFollowers: true }), dns, NOW, true)).toBeNull();
    expect(await checkVoiceActivity('@artist@mastodon.social', makeFetcher({ discoverable: false }), dns, NOW, true)).toBeNull();
  });
  test('PeerTube channel own-video Announce counts, but generic boosts never do', async () => {
    const channelId = 'https://tilvids.com/video-channels/demo';
    const videoId = 'https://tilvids.com/w/video123';
    const published = iso(-8 * 86400_000);
    const video = { type: 'Video', id: videoId, to: [PUBLIC], attributedTo: [channelId], published };
    const announce = { type: 'Announce', actor: channelId, to: [PUBLIC], object: video };
    expect(recentOutboxPublicDate({ orderedItems: [announce] }, channelId, NOW)).toBeNull();
    expect(recentOutboxPublicDate({ orderedItems: [announce] }, channelId, NOW, true)).toBe(published);
    expect(recentOutboxPublicDate({ orderedItems: [
      { ...announce, object: { ...video, attributedTo: 'https://tilvids.com/accounts/other' } },
    ] }, channelId, NOW, true)).toBeNull();
    expect(recentOutboxPublicDate({ orderedItems: [
      { ...announce, object: { ...video, id: 'https://remote.example/w/video123' } },
    ] }, channelId, NOW, true)).toBeNull();
    const fixture = (channel: boolean) => (async (url: string) => {
      const u = String(url);
      if (u.includes('/.well-known/webfinger?')) return json({
        links: [{ rel: 'self', type: 'application/activity+json', href: channelId }],
      }, 'application/jrd+json');
      if (u === channelId) return json({
        type: channel ? 'Group' : 'Person', id: channelId,
        ...(channel ? { postingRestrictedToMods: true, playlists: `${channelId}/playlists` } : {}),
        outbox: `${channelId}/outbox`,
      }, 'application/activity+json');
      if (u === `${channelId}/outbox`) return json({
        orderedItems: [{ type: 'Announce', actor: channelId, to: [PUBLIC], object: videoId }],
      }, 'application/activity+json');
      if (u === videoId) return json(video, 'application/activity+json');
      return new Response('missing', { status: 404 });
    }) as typeof fetch;
    expect(await checkVoiceActivity('@demo@tilvids.com', fixture(true), dns, NOW, true)).toBe(published);
    expect(await checkVoiceActivity('@demo@tilvids.com', fixture(false), dns, NOW, true)).toBeNull();
  });
  test('origin Mastodon transport reads only two fixed safe public paths, without credentials', async () => {
    const asked: { url: string; options: RequestInit | undefined }[] = [];
    const fetcher = (async (url: string, options?: RequestInit) => {
      asked.push({ url: String(url), options });
      if (String(url).includes('/api/v1/accounts/lookup?')) return json(acct);
      if (String(url).includes('/statuses?limit=20')) return json([status(iso(-3 * 86_400_000))]);
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    expect(await checkVoiceActivity('@artist@mastodon.social', fetcher, dns, NOW))
      .toBe(iso(-3 * 86_400_000));
    expect(asked).toHaveLength(2);
    expect(asked.every(x => x.url.startsWith('https://mastodon.social/api/v1/accounts/'))).toBe(true);
    expect(asked.every(x => x.options?.credentials === 'omit' && x.options?.redirect === 'manual' && !('authorization' in (x.options?.headers ?? {})))).toBe(true);
    expect(await checkVoiceActivity('http://127.0.0.1', fetcher, dns, NOW)).toBeNull();
    expect(asked).toHaveLength(2);
  });
});

describe('candidate directory provenance and UI eligibility', () => {
  test('all nominations have unique valid public ActivityPub handles and no guessed follower numbers', () => {
    expect(directoryCreativeVoices.length).toBeGreaterThanOrEqual(14);
    expect(new Set(directoryCreativeVoices.map(v => v.handle.toLowerCase())).size).toBe(directoryCreativeVoices.length);
    expect(directoryCreativeVoices.every(v => /^@[a-z0-9_.-]+@[a-z0-9.-]+$/i.test(v.handle))).toBe(true);
    expect(directoryCreativeVoices.every(v => v.url.startsWith('https://') && v.followers === undefined)).toBe(true);
    expect(directoryCreativeVoices.some(v => v.handle.toLowerCase().endsWith('@flipboard.com'))).toBe(true);
  });
  test('desktop and phone do not render unverified raw candidate lists', () => {
    const hook = readFileSync('src/components/social/VoicesToKnow.tsx', 'utf8');
    expect(hook).toContain('recentlyActiveVoices(candidatePool, activityDates, clockNow)');
    expect(hook).not.toContain('data?.voices ?? [...writers');
    expect(hook).toContain('setClockNow(Date.now())');
    expect(readFileSync('src/components/f7/Discover.tsx', 'utf8')).toContain('v.activityChecking');
    expect(readFileSync('device-lab/src/server/index.ts', 'utf8')).toContain("'voice-activity': voiceActivity as Mod");
    expect(readFileSync('device-lab/src/server/handlers.ts', 'utf8')).toContain('getVoiceActivity: (data: { handles: string[] })');
  });
});

describe('voice actor evidence', () => {
  test('reuses the two existing Mastodon requests; does not substitute a profile URL for missing canonical identity', async () => {
    const published = iso(-3 * 86400_000);
    const verify = async (account: Record<string, unknown>) => {
      let calls = 0;
      const f = (async (url: string) => {
        calls++;
        if (String(url).includes('/api/v1/accounts/lookup?')) return json(account);
        if (String(url).includes('/statuses?limit=20')) return json([status(published)]);
        return new Response('missing', { status: 404 });
      }) as typeof fetch;
      const evidence = await checkVoiceActivityEvidence('@artist@mastodon.social', f, dns, NOW);
      expect(calls).toBe(2);
      return evidence;
    };
    expect(await verify(acct)).toEqual({ date: published, actorId: acct.uri });
    expect(await verify({ ...acct, uri: undefined })).toEqual({ date: published, actorId: null });
    expect(await verify({ ...acct, uri: 'https://other.example/actor' })).toEqual({ date: published, actorId: null });
    expect(voiceDatesFromEvidence({ 'artist@mastodon.social': { date: published, actorId: null }, 'other@x.example': null })).toEqual({ 'artist@mastodon.social': published, 'other@x.example': null });
  });
});
