import { describe, expect, test } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';

/**
 * Release-level source contract: a private route must not quietly revert
 * to an unverified tokenFor/fedizenGet after a UI or native API refactor.
 * The full boundary semantics are exercised in owner-personal-read.test.ts.
 */
const confidential = {
  'src/lib/fedizen.functions.ts': [
    'getFedizenSaved','getFedizenBlocks','getFedizenCircleMembers',
    'getFedizenAudiences','getForYou','getFedizenPostSource',
    'getFollowRequests','getMutedAccounts','getLikedPosts',
    'getWhoReacted','searchFedizenPosts','getFedizenCircles',
    'getRecentHashtags',
  ],
  'src/lib/fedi-profile.functions.ts': [
    'getFediFollow','getFediCircles','getProfilePosts',
  ],
};
function routeOf(source: string, name: string): string {
  const begin = source.indexOf('export const ' + name + ' =');
  if (begin < 0) throw Error('Missing owner-sensitive route: '+name);
  const end = source.indexOf('\n  });', begin);
  if (end < 0) throw Error('Missing route terminator: '+name);
  return source.slice(begin,end);
}
describe('owner-private endpoint drift prevention', () => {
  for (const [file, routes] of Object.entries(confidential)) {
    const source = readFileSync(file,'utf8');
    for (const name of routes) {
      test(file + ': ' + name + ' preflights and postflights the original owner grant', () => {
        const section = routeOf(source,name);
        expect(section).toContain('requireSupabaseAuth');
        expect(section).toContain('assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId)');
        expect(section).toMatch(/ownerPersonalRead\(context\.userId, (?:c\.grant|t), async \(\) => \{/);
        expect(section).toMatch(/return authorized\.ok \? authorized\.value :/);
        expect(section.indexOf('ownerPersonalRead(context.userId')).toBeLessThan(section.lastIndexOf('return authorized.ok'));
      });
    }
  }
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
