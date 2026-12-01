import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fromStatuses, type FedizenPost } from '../src/lib/fedizen-feed';
import { translationJob } from '../src/lib/translation/segments';
import {
  translationPayloadDigest, proveCurrentPublicTranslation,
} from '../src/lib/translation/public-proof';
import { engines, noEngine, canLeaveDevice } from '../src/lib/translation/plan';
import { parseTranslation } from '../src/lib/translation/prefs';
import { fedizenGet } from '../src/lib/fedizen.server';
import { resetRateLimitState } from '../src/lib/fedizen-rate-limit';

const id = '01PUBLICPROOF';
const post = (overrides: Partial<FedizenPost> = {}): FedizenPost => ({
  id, statusId: id, author: 'Writer', handle: '@writer@fedizen.net',
  paragraphs: ['Bonjour le monde'], url: 'https://fedizen.net/post/' + id,
  visibility: 'public', language: 'fr', ...overrides,
});
const digest = (p: FedizenPost) => translationPayloadDigest(translationJob(p, 'html').texts);

describe('verified public translation fallback', () => {
  test('explicit provider visibility and exact status/body allow public or unlisted', async () => {
    const p = post({ cw: 'Attention', alt: ['Description en français'] });
    const hash = (await digest(p))!;
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(await proveCurrentPublicTranslation(p, id, hash)).toBe('verified');
    expect(await proveCurrentPublicTranslation({ ...p, visibility: 'unlisted' }, id, hash))
      .toBe('verified');
  });

  test('a public-looking link or unknown Group/GraphQL audience is never public proof', async () => {
    const p = post({ visibility: undefined });
    const hash = (await digest(p))!;
    expect(canLeaveDevice(p)).toBe(false);
    expect(await proveCurrentPublicTranslation(p, id, hash)).toBe('unverified');
    expect(await proveCurrentPublicTranslation({ ...p, statusId: undefined }, id, hash))
      .toBe('unverified');
    expect(await proveCurrentPublicTranslation(null, id, hash)).toBe('unverified');
    const prefs = { ...parseTranslation(null), cloud: 'deepl' as const };
    expect(engines(p, prefs, { manual: true, device: false, cloudReady: true })).toEqual([]);
    expect(noEngine(p, prefs, { device: false, cloudReady: true }))
      .toBe('audience-unverified');
  });

  test('followers-only and direct content never leave the browser despite matching digest', async () => {
    const hash = (await digest(post()))!;
    for (const visibility of ['private', 'direct'] as const) {
      expect(await proveCurrentPublicTranslation(post({ visibility }), id, hash))
        .toBe('not-public');
      expect(canLeaveDevice(post({ visibility }))).toBe(false);
    }
  });

  test('source edits, alt, poll, CW, ID mismatch or link changes never reuse public proof', async () => {
    const p = post({
      cw: 'Avertissement', alt: ['Portrait de l’auteur'],
      pollState: { id: 'POLL', options: [{ title: 'Oui' }, { title: 'Non' }],
        multiple: false, expired: false, voted: false, ownVotes: [] },
    });
    const hash = (await digest(p))!;
    for (const changed of [
      { ...p, paragraphs: ['Un secret'] },
      { ...p, cw: 'Modifié' },
      { ...p, alt: ['Une information privée'] },
      { ...p, pollState: { ...p.pollState!, options: [{ title: 'Jamais' }] } },
    ]) {
      expect(await proveCurrentPublicTranslation(changed, id, hash)).toBe('changed');
    }
    expect(await proveCurrentPublicTranslation({ ...p, statusId: '01OTHER' }, id, hash))
      .toBe('unverified');
  });

  test('invalid lengths cannot become translation public proofs', async () => {
    expect(await translationPayloadDigest([])).toBeNull();
    expect(await translationPayloadDigest(Array(65).fill('x'))).toBeNull();
    expect(await translationPayloadDigest(['x'.repeat(20_001)])).toBeNull();
  });

  test('Bonfire provider normalization preserves explicit visibility but never invents it', async () => {
    const makeStatus = (visibility?: string) => fromStatuses([{
      id, created_at: '2026-11-30T12:00:00Z',
      content: '<p>Bonjour le monde</p>',
      account: { id: 'WRITER', acct: 'writer', display_name: 'Writer' },
      ...(visibility ? { visibility } : {}),
    }] as never)[0];
    const known = makeStatus('public');
    expect(known.visibility).toBe('public');
    expect(makeStatus().visibility).toBeUndefined();
    expect(await proveCurrentPublicTranslation(makeStatus(), id,
      (await digest(known))!)).toBe('unverified');
  });

  test('the manual UI requests exact provider proof; previews never inherit it', () => {
    const ui = readFileSync('src/components/social/useTranslation.tsx', 'utf8');
    expect(ui).toContain('manual && !canLeaveDevice(like)');
    expect(ui).toContain('item.verifyStatusId && user');
    expect(ui).toContain("item.job('html').texts");
    expect(ui).toContain('verifyPublicTranslationPost');
    expect(ui).toContain("status !== 'verified'");
    const preview = ui.slice(ui.indexOf('export function usePreviewTranslation'));
    expect(preview).not.toContain('verifyStatusId:');
    const server = readFileSync('src/lib/translation.functions.ts', 'utf8');
    const proof = server.slice(server.indexOf('export const verifyPublicTranslationPost'));
    expect(proof).toContain("freshProvider: true");
    expect(proof).toContain("method: 'POST'");
    expect(proof).toContain("sameSession(data.expectedAtlasUserId, context.userId)");
    expect(proof).not.toContain('post: post');
  });
});

describe('Fedizen public proof requires provider-fresh status, no stale 30s response', () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => resetRateLimitState());
  afterEach(() => { globalThis.fetch = realFetch; });

  test('subsequent fresh status visibly reflects a public-to-private change', async () => {
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls++;
      return new Response(JSON.stringify({
        id, url: 'https://fedizen.net/post/' + id,
        account: { id: 'WRITER', acct: 'writer', display_name: 'Writer' },
        content: '<p>Bonjour le monde</p>',
        created_at: '2026-11-30T12:00:00Z',
        visibility: calls === 1 ? 'public' : 'private',
      }), { status: 200 });
    }) as typeof fetch;
    const path = '/api/v1/statuses/' + id;
    const baseline = await fedizenGet('proof-owner', path);
    expect((baseline.data[0] as { visibility: string }).visibility).toBe('public');
    const verified = await fedizenGet('proof-owner', path, { freshProvider: true });
    expect((verified.data[0] as { visibility: string }).visibility).toBe('private');
    expect(calls).toBe(2);
    expect(await proveCurrentPublicTranslation(fromStatuses(verified.data as never)[0], id,
      (await digest(post()))!)).toBe('not-public');
  });

  test('fresh request still respects 429 and never retries', async () => {
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls++;
      return new Response('', { status: 429, headers: { 'retry-after': '30' } });
    }) as typeof fetch;
    const path = '/api/v1/statuses/' + id;
    expect((await fedizenGet('429-proof-owner', path, { freshProvider: true })).status).toBe(429);
    expect((await fedizenGet('429-proof-owner', path, { freshProvider: true })).status).toBe(429);
    expect(calls).toBe(1);
  });
});
