import { describe, expect, test } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';

/**
 * Release-level source contract: a private route must not quietly revert
 * to an unverified tokenFor/fedizenGet after a UI or native API refactor.
 * The full boundary semantics are exercised in owner-personal-read.test.ts.
 */
const confidential = {
  'src/lib/fedizen.functions.ts': [
    'getFedizenViewer','getFedizenStatus',
    'getNotificationMarker','getHomeMarker','getFedizenSaved',
    'getFedizenBlocks','getFedizenCircleMembers','getFedizenAudiences',
    'getForYou','getFedizenTagFeed','getFedizenLocal','getCircleFeed',
    'getFedizenPostSource','getFollowRequests','getMutedAccounts',
    'getLikedPosts','getWhoReacted','searchFedizenPosts',
    'getFedizenCircles','getRecentHashtags','getFollowedTags',
    'getFedizenComposeLimits','getFedizenPoll','getRelayFollows',
    'getFollowedHandles','suggestHashtags','searchFedizenPeople',
    'getFedizenPostAudience','getMyActivity',
  ],
  'src/lib/fedi-profile.functions.ts': [
    'getFediFollow','getFediCircles','getProfilePosts',
  ],
  'src/lib/spotlight.functions.ts': ['getViewerSpotlight','getHiddenAccounts'],
  'src/lib/origin-replies.functions.ts': ['getOriginReplies'],
  'src/lib/translation.functions.ts': [
    'verifyPublicTranslationPost','getInstanceTranslationSupport','translateWithInstance',
  ],
  'src/lib/intelligence.functions.ts': ['followingAmong'],
};
const noBrowserIntent = new Set([
  'getInstanceTranslationSupport',
]);
const sessionBoundRoutes = new Set(['verifyPublicTranslationPost','translateWithInstance','followingAmong']);

function routeOf(source: string, name: string): string {
  const begin = source.indexOf('export const ' + name + ' =');
  if (begin < 0) throw Error('Missing owner-sensitive route: '+name);
  const handlerEnd = source.indexOf('\n  });', begin);
  const nextExport = source.indexOf('\nexport const ', begin + 16);
  const end = Math.min(...[handlerEnd, nextExport].filter(n => n > begin));
  if (!Number.isFinite(end)) throw Error('Missing route terminator: '+name);
  return source.slice(begin,end);
}
describe('owner-private endpoint drift prevention', () => {
  for (const [file, routes] of Object.entries(confidential)) {
    const source = readFileSync(file,'utf8');
    for (const name of routes) {
      test(file + ': ' + name + ' preflights and postflights the original owner grant', () => {
        const section = routeOf(source,name);
        expect(section).toContain('requireSupabaseAuth');
        if (!noBrowserIntent.has(name)) {
          expect(section).toContain(
            sessionBoundRoutes.has(name)
              ? 'sameSession(data.expectedAtlasUserId, context.userId)'
              : 'assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId)'
          );
        }
        expect(section).toMatch(/ownerPersonalRead(?:<[^\n]*>)?\(context\.userId, (?:c\.grant|t|connected|grant|conn), async \(\) => (?:\{|\()/);
        expect(section).toMatch(/return authorized\.ok \? authorized\.value :/);
        expect(section.indexOf('ownerPersonalRead')).toBeLessThan(section.lastIndexOf('return authorized.ok'));
      });
    }
  }
  test('profile Follow/Unfollow fences the original owner grant before and after non-repeatable egress', () => {
    const source=readFileSync('src/lib/fedi-profile.functions.ts','utf8');
    const section=routeOf(source,'setFediFollow');
    expect(section).toContain('beginOwnerReadBatch(context.userId, t)');
    // Before lookup, after provider reply, and the actual transport dispatch callback.
    expect(section.match(/authority.mayWrite\(\)/g)).toHaveLength(3);
    expect(section).toContain('undefined, () => authority.mayWrite()');
    const dispatch=section.indexOf("const r = await fedizenSend(t.access_token");
    expect(section.indexOf('beginOwnerReadBatch')).toBeLessThan(dispatch);
    expect(section.indexOf('authority.mayWrite()')).toBeLessThan(dispatch);
    expect(section.lastIndexOf('authority.mayWrite()')).toBeGreaterThan(dispatch);
    expect(section).not.toContain('retryFedizenSend');
  });

  test('mutating Fedizen handlers share the canonical grant preflight; no retry on failed admission', () => {
    const src=readFileSync('src/lib/fedizen.functions.ts','utf8');
    const beginning=src.slice(
      src.indexOf('async function connection(userId: string, write = false)'),
      src.indexOf('/** Your Fedizen bookmarks, newest first.')
    );
    expect(beginning).toContain('if (write && !hasScope(t.scope,');
    expect(beginning).toContain('if (!write) return {');
    expect(beginning).toContain('send: denyWrite');
    expect(beginning).toContain('beginOwnerReadBatch(userId, t)');
    expect(beginning).toContain('ownerWriteGuard(batch)');
    expect(beginning).toContain('fedizenSend(t.access_token, method, path, body, mayWrite)');
    expect(beginning).toContain('(await mayWrite()) ? r : denyWrite()');
    expect(beginning).toContain("return { error: 'unavailable' as const }");
    expect(beginning).not.toContain('setTimeout(');
  });

  test('new authenticated Fedizen GET routes cannot silently omit a canonical owner boundary', () => {
    for (const file of ['src/lib/fedizen.functions.ts','src/lib/fedi-profile.functions.ts',
      'src/lib/spotlight.functions.ts','src/lib/origin-replies.functions.ts',
      'src/lib/translation.functions.ts']) {
      const source=readFileSync(file,'utf8');
      const routes=[...source.matchAll(/export const (\w+)\s*=\s*createServerFn\(\{\s*method:\s*['"]GET['"]/g)];
      for (const [idx, match] of routes.entries()) {
        const body=routeOf(source,match[1]);
        if (!body.includes('requireSupabaseAuth')) continue;
        if (!/(?:tokenFor(?:ObservedConnection)?\(|connection\(context\.userId|fedizenGet\()/.test(body)) continue;
        expect(
          /ownerPersonalRead(?:<[^\n]*>)?\(context\.userId|beginOwnerReadBatch\(|verifiedNativeBonfireConnection\(/.test(body)
        ).toBe(true);
      }
    }
  });

  test('profile activity always derives its account from Fedizen and clears profile data on disconnect', () => {
    const source=readFileSync('src/lib/fedizen.functions.ts','utf8');
    const section=routeOf(source,'getMyActivity');
    expect(section).toContain('me.extend({ max: z.string().min(1).max(512).optional() }).strict()');
    expect(section).not.toContain('data.accountId');
    expect(section).toContain('const id = viewer.id;');
    expect(section.indexOf('matchesLinkedFedizenHandle(t.account_handle, viewer.handle)')).toBeLessThan(section.indexOf('const r = await fedizenGet'));
    const client=readFileSync('src/components/social/useFedizen.ts','utf8');
    const disconnect=client.slice(client.indexOf('    disconnect: async () => {'));
    for (const key of ['fedizen-my-activity', 'fedizen-my-groups']) {
      expect(disconnect).toContain(`['${key}', id]`);
    }
  });

  test('connection-status requests carry the initiating owner and stale error data cannot authorize client controls', () => {
    const server=readFileSync('src/lib/fedizen.functions.ts','utf8');
    const body=routeOf(server,'getFedizenStatus');
    expect(body).toContain('expectedAtlasUserId: z.string().uuid()');
    expect(body).toContain('assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId)');
    expect(body).toContain('fedizenConnectionUnavailable()');
    for (const file of ['useGroups.ts','useThread.ts','usePublish.ts','useFediProfile.ts','useIntelligence.tsx','ConversationParts.tsx']) {
      const source=readFileSync('src/components/social/'+file,'utf8');
      expect(source).toContain('statusFn({ data: { expectedAtlasUserId: user.id } })');
    }
    expect(readFileSync('src/components/social/usePublish.ts','utf8')).toContain('const canPost = status.isSuccess &&');
    const disconnect=readFileSync('src/components/social/useFedizen.ts','utf8');
    expect(disconnect).toContain("qc.cancelQueries({ queryKey: ['fedizen-status', id], exact: true })");
    expect(disconnect).toContain("qc.setQueryData(['fedizen-status', id], { connected: false");
  });

  test('provider-wide revision contract is present on main but never falsely marked implemented', () => {
    expect(existsSync('docs/FEDIZEN_VIEWER_FEED_REVISION_CONTRACT.md')).toBe(true);
    const text=readFileSync('docs/FEDIZEN_VIEWER_FEED_REVISION_CONTRACT.md','utf8');
    expect(text).toContain('NOT implemented or deployed');
    expect(text).toContain('STALE_REVISION');
    expect(text).toContain('older');
  });
  test('dedicated witness stays conditional on the tested rollout flag', () => {
    const s=readFileSync('src/lib/fedizen-owner-batch-witness.server.ts','utf8');
    expect(s).toContain("process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'] === 'verified'");
    expect(s).toContain('if (!(await verified(currentLocal))) return null;');
    expect(s).toContain('return { mayPublish: () => verified(currentLocal), mayWrite: () => verified(currentGrant) };');
  });
});
