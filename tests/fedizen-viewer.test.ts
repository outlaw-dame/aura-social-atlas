import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { avatarFromVerifiedFedizenActor, fedizenIdentityPresentation, fedizenPortraitCacheKey, fedizenPortraitQueryOptions, matchingFedizenPortrait, fedizenSignInIdentity, parseFedizenViewer, signedInThroughFedizen } from '../src/lib/fedizen-viewer';
import { readVerifiedFedizenViewer, verifyFedizenReadGrant } from '../src/lib/fedizen.server';

import { resetRateLimitState } from '../src/lib/fedizen-rate-limit';
import { beginOwnerReadBatch } from '../src/lib/fedizen-owner-batch-witness.server';
import { withOwnerReadDispatch } from '../src/lib/owner-read-dispatch.server';
beforeEach(resetRateLimitState);
afterEach(resetRateLimitState);

const account = {
  id: '01ABCDE', acct: 'reader', username: 'reader',
  display_name: 'Real Fedizen Name',
  avatar: 'https://fedizen.net/uploads/real-avatar.png',
  header: 'https://fedizen.net/uploads/cover.webp',
  url: 'https://fedizen.net/@reader',
  followers_count: 42, following_count: 17, statuses_count: 9,
};

describe('verified social identity presentation', () => {
  test('displays the actual owner avatar, name, canonical handle and real API counts', () => {
    expect(parseFedizenViewer(account)).toEqual({
      id: '01ABCDE',
      handle: '@reader@fedizen.net',
      name: 'Real Fedizen Name',
      avatar: 'https://fedizen.net/uploads/real-avatar.png',
      header: 'https://fedizen.net/uploads/cover.webp',
      profileUrl: 'https://fedizen.net/@reader',
      followers: 42, following: 17, posts: 9,
    });
  });

  test('no avatar fallback can masquerade as the actual connected Fedizen avatar', () => {
    const viewer = parseFedizenViewer({ ...account, avatar: 'https://fedizen.net/images/avatar.png' });
    expect(viewer?.avatar).toBeNull();
    expect(parseFedizenViewer({ ...account, avatar: 'http://fedizen.net/unsafe.png' })?.avatar).toBeNull();
    expect(parseFedizenViewer({ ...account, avatar: 'https://localhost/unsafe.png' })?.avatar).toBeNull();
    expect(parseFedizenViewer({ ...account, avatar: 'https://user:secret@fedizen.net/a.png' })?.avatar).toBeNull();
    expect(parseFedizenViewer({ ...account, avatar: 'javascript:alert(1)' })?.avatar).toBeNull();
  });

  test('Bonfire placeholder falls back only to the same verified ActivityPub actor', () => {
    const viewer = parseFedizenViewer({ ...account, avatar: 'https://fedizen.net/images/avatar.png' })!;
    const actor = {
      id: 'https://fedizen.net/actors/reader', preferredUsername: 'reader',
      icon: { url: 'https://cdn.example.org/real-avatar.webp' },
    };
    expect(avatarFromVerifiedFedizenActor(viewer, actor)).toBe('https://cdn.example.org/real-avatar.webp');
    expect(avatarFromVerifiedFedizenActor(viewer, { ...actor, preferredUsername: 'another-reader' })).toBeNull();
    expect(avatarFromVerifiedFedizenActor(viewer, { ...actor, id: 'https://example.org/actors/reader' })).toBeNull();
    expect(avatarFromVerifiedFedizenActor(viewer, { ...actor, icon: 'http://localhost/steal' })).toBeNull();
    expect(avatarFromVerifiedFedizenActor(viewer, { ...actor, icon: { url: 'https://fedizen.net/images/avatar.png' } })).toBeNull();
    expect(avatarFromVerifiedFedizenActor({ ...viewer, profileUrl: null }, actor)).toBeNull();
  });

  test('never misrepresents unavailable statistics as zero', () => {
    const viewer = parseFedizenViewer({ ...account, display_name: '', followers_count: undefined, following_count: -1, statuses_count: '12' });
    expect(viewer?.name).toBe('reader');
    expect(viewer?.followers).toBeNull();
    expect(viewer?.following).toBeNull();
    expect(viewer?.posts).toBeNull();
  });

  test('rejects malformed accounts, off-server handles and unrelated URLs', () => {
    expect(parseFedizenViewer(null)).toBeNull();
    expect(parseFedizenViewer({ ...account, id: null })).toBeNull();
    expect(parseFedizenViewer({ ...account, acct: 'evil@example.org' })).toBeNull();
    expect(parseFedizenViewer({ ...account, url: 'https://example.org/not-fedizen' })?.profileUrl).toBeNull();
    expect(parseFedizenViewer({ ...account, acct: '@reader@fedizen.net' })?.handle).toBe('@reader@fedizen.net');
  });

  test('Fedizen OIDC logins do not receive a generated local avatar as social identity', () => {
    expect(signedInThroughFedizen({ app_metadata: { provider: 'custom:app-oidc' } })).toBe(true);
    expect(signedInThroughFedizen({ identities: [{ provider: 'custom:app-oidc' }] })).toBe(true);
    expect(signedInThroughFedizen({ app_metadata: { providers: ['email', 'custom:app-oidc'] } })).toBe(true);
    expect(signedInThroughFedizen({ app_metadata: { provider: 'email' } })).toBe(false);
    expect(signedInThroughFedizen(null)).toBe(false);
  });

  test('OIDC sign-in renders the Bonfire identity before a viewer read, without local metadata', () => {
    const identity = { provider: 'custom:app-oidc', identity_data: {
      iss: 'https://fedizen.net', preferred_username: 'reader', name: 'Reader', picture: account.avatar,
    } };
    expect(fedizenIdentityPresentation(null, [identity])).toEqual({
      name: 'Reader', handle: '@reader@fedizen.net', avatar: account.avatar,
    });
    expect(fedizenIdentityPresentation(null, [{ provider: 'email', identity_data: identity.identity_data }])).toEqual({
      name: 'Bonfire account', handle: '', avatar: null,
    });
    expect(fedizenSignInIdentity([identity, identity])).toBeNull();
    expect(fedizenSignInIdentity([{ ...identity, identity_data: { ...identity.identity_data, preferred_username: 'other@example.org' } }])).toBeNull();
    expect(fedizenSignInIdentity([{ ...identity, identity_data: { ...identity.identity_data, iss: 'https://other.example' } }])).toBeNull();
    for (const picture of ['javascript:alert(1)', 'http://fedizen.net/a', 'https://localhost/a', 'https://fedizen.net/images/avatar.png']) {
      expect(fedizenSignInIdentity([{ ...identity, identity_data: { ...identity.identity_data, picture } }])?.avatar).toBeNull();
    }
    const viewer = parseFedizenViewer(account)!;
    expect(fedizenIdentityPresentation(viewer, [identity])).toEqual({
      name: viewer.name, handle: viewer.handle, avatar: viewer.avatar,
    });
    expect(fedizenIdentityPresentation({ ...viewer, avatar: null }, [identity]).avatar).toBeNull();
  });

  test('presentation portrait is isolated by session, OIDC stable subject, and matching handle', () => {
    const identity = { provider: 'custom:app-oidc', identity_data: { iss: 'https://fedizen.net', sub: 'subject-a', preferred_username: 'reader' } };
    const key = fedizenPortraitCacheKey('owner-a', 'session-a', [identity]);
    expect(key).not.toBeNull();
    const viewer = parseFedizenViewer(account)!;
    expect(matchingFedizenPortrait(viewer, key)).toBe(account.avatar);
    expect(matchingFedizenPortrait({ ...viewer, handle: '@other@fedizen.net' }, key)).toBeNull();
    expect(matchingFedizenPortrait({ ...viewer, avatar: null }, key)).toBeNull();
    expect(fedizenPortraitCacheKey('owner-b', 'session-a', [identity])).not.toEqual(key);
    expect(fedizenPortraitCacheKey('owner-a', 'session-b', [identity])).not.toEqual(key);
    expect(fedizenPortraitCacheKey('owner-a', 'session-a', [{ ...identity, identity_data: { ...identity.identity_data, sub: 'subject-b' } }])).not.toEqual(key);
    expect(fedizenPortraitCacheKey('owner-a', null, [identity])).toBeNull();
    expect(fedizenPortraitCacheKey('owner-a', 'session-a', [{ ...identity, identity_data: { ...identity.identity_data, sub: '' } }])).toBeNull();
    expect(fedizenPortraitCacheKey('owner-a', 'session-a', [identity, identity])).toBeNull();
  });

  test('disabled portrait observer holds memory across cache GC, never fetches, and retires on withdrawal', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: 10, retry: false } } });
    const key = fedizenPortraitCacheKey('owner-a', 'session-a', [{ provider: 'custom:app-oidc', identity_data: {
      iss: 'https://fedizen.net', sub: 'subject-a', preferred_username: 'reader',
    } }])!;
    let calls = 0;
    const options = fedizenPortraitQueryOptions(key);
    const observer = new QueryObserver(qc, { ...options, queryFn: async () => { calls++; return options.queryFn(); } });
    const unsubscribe = observer.subscribe(() => {});
    try {
      qc.setQueryData(key, account.avatar);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(qc.getQueryData(key)).toBe(account.avatar);
      expect(observer.getCurrentResult().data).toBe(account.avatar);
      expect(calls).toBe(0);
      qc.setQueryData(key, null);
      expect(observer.getCurrentResult().data).toBeNull();
      qc.removeQueries({ queryKey: ['fedizen-signin-portrait', 'owner-a'] });
      expect(qc.getQueryData(key)).toBeUndefined();
      expect(calls).toBe(0);
    } finally { unsubscribe(); qc.clear(); }
  });

  test('account and profile surfaces never substitute Atlas-local social details', () => {
    const auth = readFileSync('src/components/social/AuthState.tsx', 'utf8');
    expect(auth).toContain(".select('featured_hashtags')");
    expect(auth).not.toContain('display_name');
    expect(auth).not.toContain('avatar_key');
    expect(auth).not.toContain('created_at');
    const hook = readFileSync('src/components/social/useFedizenIdentity.ts', 'utf8');
    expect(hook).toContain('fedizenIdentityPresentation(viewer, user?.identities)');
    expect(hook).toContain('!viewer && !disconnected && portraitKey');
    expect(hook).not.toContain('profile?.display_name');
    expect(hook).not.toContain('avatarPreset');
    expect(hook).not.toContain('user?.email');
    for (const file of ['src/components/social/ProfilePage.tsx', 'src/components/f7/ProfileView.tsx']) {
      const source = readFileSync(file, 'utf8');
      expect(source).not.toContain('profile?.bio');
      expect(source).not.toContain('Atlas account created');
      expect(source).not.toContain('Your Atlas session is signed in');
      expect(source).not.toContain('updateProfile({ bio:');
    }
    expect(readFileSync('src/components/social/AccountButton.tsx', 'utf8')).not.toContain('Checking Fedizen');
  });

  test('real viewer transport uses fixed verified credential path and rejects upstream failures', async () => {
    let verifiedUrl = '';
    let verifiedAuth = '';
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      verifiedUrl = String(input);
      verifiedAuth = new Headers(init?.headers).get('authorization') || '';
      return new Response(JSON.stringify(account), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const profile = await readVerifiedFedizenViewer('dummy-test-token', fetcher);
    expect(profile?.avatar).toBe(account.avatar);
    expect(verifiedUrl).toBe('https://fedizen.net/api/v1/accounts/verify_credentials');
    expect(verifiedAuth).toBe('Bearer dummy-test-token');
    expect(await verifyFedizenReadGrant('dummy-test-token', fetcher)).toBe('reader');

    const failed = (async () => new Response('{}', { status: 401 })) as typeof fetch;
    expect(await readVerifiedFedizenViewer('dummy-test-token', failed)).toBeNull();
    expect(await verifyFedizenReadGrant('dummy-test-token', failed)).toBeNull();
  });

  test('identity transport does not dispatch after original owner consent is withdrawn', async () => {
    const owner = '11111111-1111-4111-8111-111111111111';
    const grant = {access_token:'identity-fixture',cache_generation:'22222222-2222-4222-8222-222222222222'};
    let valid = true, calls = 0;
    const authority = await beginOwnerReadBatch(owner, grant, async()=>valid,true);
    expect(authority).not.toBeNull();
    valid=false;
    const viewer = await withOwnerReadDispatch(owner,grant,authority!,()=>readVerifiedFedizenViewer(grant.access_token,(async()=>{calls++;return new Response(JSON.stringify(account));}) as typeof fetch));
    expect(viewer).toBeNull();
    expect(calls).toBe(0);
  });

  test('provider 429 cools identity reads without another upstream attempt', async () => {
    let calls=0;
    const fetcher=(async()=>{calls++;return new Response(null,{status:429,headers:{'retry-after':'60'}});}) as typeof fetch;
    expect(await readVerifiedFedizenViewer('identity-rate-limit-fixture',fetcher)).toBeNull();
    expect(await readVerifiedFedizenViewer('identity-rate-limit-fixture',fetcher)).toBeNull();
    expect(calls).toBe(1);
  });

  test('concurrent identity reads share essential-read capacity instead of opening unlimited sockets', async () => {
    const { fedizenReadBudget, FEDIZEN_READ_BUDGET } = await import('../src/lib/fedizen-read-budget');
    let calls = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetcher = (async () => { calls++; await gate; return new Response(JSON.stringify(account)); }) as typeof fetch;
    const jobs = Array.from({ length: FEDIZEN_READ_BUDGET.perAccountModeration + 2 }, () =>
      readVerifiedFedizenViewer('identity-concurrent-fixture', fetcher));
    try {
      const deadline = Date.now() + 1500;
      while (calls < FEDIZEN_READ_BUDGET.perAccountModeration && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 5));
      expect(calls).toBe(FEDIZEN_READ_BUDGET.perAccountModeration);
      expect(fedizenReadBudget.snapshot.waiting).toBe(2);
    } finally { release(); await Promise.all(jobs); }
    expect(fedizenReadBudget.snapshot.waiting).toBe(0);
  });

  test('all owner views use the verified profile source and server checks the stored connection owner', () => {
    const server = readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    expect(server).toContain('getFedizenViewer');
    expect(server).toContain('matchesLinkedFedizenHandle(connected.account_handle, viewer.handle)');
    const files = [
      'src/components/social/ProfilePage.tsx',
      'src/components/f7/ProfileView.tsx',
      'src/components/social/AccountButton.tsx',
      'src/components/social/Discovery.tsx',
      'src/components/f7/AtlasMobileApp.tsx',
    ];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source).toContain('useFedizenIdentity');
    }
  });

  test('disconnect cancels and clears the verified identity cache before showing another account', () => {
    const source = readFileSync('src/components/social/useFedizen.ts', 'utf8');
    expect(source).toContain("qc.cancelQueries({ queryKey: ['fedizen-viewer', id], exact: true })");
    expect(source).toContain("qc.setQueryData(['fedizen-viewer', id], { connected: false, viewer: null })");
    expect(source).toContain("['fedizen-signin-portrait', id]");
    expect(source).toContain("['fedizen-my-profile', id]");
  });
});
