import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Static route contract complements the executable zero-egress SQL-denial tests.
// It must not silently regress when a future developer changes one helper.
const handlers = readFileSync('src/lib/fedizen-profile.functions.ts', 'utf8');
const profiles = readFileSync('src/lib/fedizen-profile.server.ts', 'utf8');
const blocking = readFileSync('src/lib/server-block.server.ts', 'utf8');

function route(name: string): string {
  const start = handlers.indexOf('export const ' + name + ' =');
  const end = handlers.indexOf('\n  });', start);
  if (start < 0 || end < 0) throw Error('Missing authenticated profile route: ' + name);
  return handlers.slice(start, end);
}

describe('P0 owner-bound native GraphQL profile mutation dispatch', () => {
  test('profile and image helper require original owner permit before network', () => {
    expect(profiles).toContain('ownerPermit: OwnerWriteGuard');
    expect((profiles.match(/authorizeMutation: ownerPermit/g) ?? [])).toHaveLength(2);
    for (const name of ['saveMyFedizenProfile', 'saveMyFedizenProfileImage']) {
      const body = route(name);
      expect(body).toContain('verifiedNativeBonfireConnection');
      expect(body).toContain('c.ownerBatch.mayWrite');
      expect(body).toMatch(/updateMyFedizenProfile(?:Image)?\([\s\S]*?, c\.ownerBatch\.mayWrite\)/);
      expect((body.match(/await c\.ownerBatch\.mayWrite\(\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
    }
  });

  test('native domain block must pass same original consent to GraphQL transport', () => {
    expect(blocking).toContain('ownerPermit: OwnerWriteGuard');
    expect(blocking).toContain('authorizeMutation: ownerPermit');
    const body = route('blockFedizenServer');
    expect(body).toContain('verifiedNativeBonfireConnection');
    expect(body).toContain('blockServer(c.accessToken, server, c.ownerBatch.mayWrite)');
    expect((body.match(/await c\.ownerBatch\.mayWrite\(\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });
});
