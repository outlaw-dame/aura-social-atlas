import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { validRelayActionCandidate, verifiedRelayActionTarget } from '../src/lib/relay-action-target';
import type { SpotlightModeration } from '../src/lib/spotlight-curation';

const candidate = { objectId: 'https://mastodon.social/objects/1', actorId: 'https://mastodon.social/users/ann', handle: '@ann@mastodon.social' };
const policy: SpotlightModeration = { blockedHandles: [], mutedHandles: [], blockedIds: [], mutedIds: [], blockedDomains: [], domainCoverage: 'complete' };
const status = { id: 'fedizen-status', uri: candidate.objectId, visibility: 'public', account: { id: 'fedizen-account', uri: candidate.actorId, acct: 'ann@mastodon.social' } };

describe('relay interaction target', () => {
  test('accepts one exact public original with independently verified actor identity', () => {
    expect(validRelayActionCandidate(candidate)).toBe(true);
    expect(verifiedRelayActionTarget([status], candidate, policy)).toBe(status);
  });
  test('rejects mismatched object, actor, wrapper, audience, duplicate or unbounded search result', () => {
    for (const hits of [
      [{ ...status, uri: 'https://mastodon.social/objects/2', url: candidate.objectId }],
      [{ ...status, account: { ...status.account, uri: undefined, url: candidate.actorId } }],
      [{ ...status, account: { ...status.account, uri: 'https://mastodon.social/users/other' } }],
      [{ ...status, account: { ...status.account, acct: 'other@mastodon.social' } }],
      [{ ...status, account: { ...status.account, id: '../other' } }],
      [{ ...status, id: '../wrong' }],
      [{ ...status, reblog: status }], [{ ...status, quote: status }],
      [{ ...status, visibility: 'private' }], [{ ...status, visibility: 'unlisted' }],
      [status, status], Array.from({length:21}, () => status), null,
    ]) expect(verifiedRelayActionTarget(hits, candidate, policy)).toBeNull();
  });
  test('rejects unsafe and conflicting candidate URLs or handles', () => {
    for (const c of [
      {...candidate, objectId:'http://mastodon.social/objects/1'},
      {...candidate, objectId:'https://remote.example/objects/1'},
      {...candidate, actorId:'https://fosstodon.org/users/ann'},
      {...candidate, objectId:'https://fosstodon.org/objects/1'},
      {...candidate, objectId:candidate.objectId+'#fragment'},
      {...candidate, actorId:'https://ann:secret@mastodon.social/users/ann'},
      {...candidate, handle:'ann'},
      {...candidate, handle:'ann@fosstodon.org'},
    ]) expect(validRelayActionCandidate(c)).toBe(false);
  });
  test('requires complete native coverage, respects owner account IDs, aliases and blocked domains', () => {
    for (const p of [
      {...policy, domainCoverage:'unavailable' as const},
      {...policy, blockedHandles:['ann@mastodon.social']},
      {...policy, mutedHandles:['@ann@mastodon.social']},
      {...policy, blockedIds:['fedizen-account']},
      {...policy, mutedIds:['fedizen-account']},
      {...policy, blockedDomains:['mastodon.social']},
    ]) expect(verifiedRelayActionTarget([status], candidate, p)).toBeNull();
  });
  test('explicit on-demand resolution uses existing owner boundary and no remote import or seed', () => {
    const code = readFileSync('src/lib/fedizen.functions.ts','utf8');
    const route = code.slice(code.indexOf('export const getFedizenRelayActionTarget'), code.indexOf('export const getFedizenPostAudience'));
    expect(route).toContain("process.env['ATLAS_RELAY_ACTION_TARGET_READ'] !== 'verified'");
    expect(route).toContain('assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId)');
    expect(route).toContain('ownerPersonalRead(context.userId, grant');
    expect(route).toContain('limit=20&resolve=false');
    expect(route).not.toContain('fedizenSend(');
    const ui = readFileSync('src/components/social/RelayInteraction.tsx','utf8');
    expect(ui).toContain('useVerifiedDiscoveryItems(items, subject)');
    expect(ui).toContain('openPost({ statusId: cleared.statusId })');
    expect(ui).toContain('if (onOpen) onOpen(cleared.statusId)');
    const desktop = readFileSync('src/components/social/Discovery.tsx','utf8');
    expect(desktop).toContain("<GatewayDiscovery onOpen={id => void navigate({ to: '/post/$id', params: { id } })}");
    const list = readFileSync('src/components/social/GatewayDiscovery.tsx','utf8');
    expect(list).toContain('canResolve && active && user && <RelayInteraction');
  });
});
