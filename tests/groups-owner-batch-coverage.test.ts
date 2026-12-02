import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Post-refactor guardrails: group private reads and membership changes MUST
// preserve the original provider grant, not trust cached bearer or group ID.
const src = readFileSync('src/lib/groups.server.ts', 'utf8');
const handlers = readFileSync('src/lib/groups.functions.ts', 'utf8');

function section(startName: string, endName?: string) {
  const a = src.indexOf('export async function ' + startName + '(');
  const b = endName ? src.indexOf('export async function ' + endName + '(', a) : src.length;
  if (a === -1 || b === -1) throw Error('Group operation not found: ' + startName);
  return src.slice(a, b);
}

describe('P0 group owner-grant witness coverage', () => {
  test('private memberships use one original owner batch with publish-time verification', () => {
    const read = section('memberships', 'setMembership');
    expect(read).toContain('ownerBatch(userId, t)');
    expect(read).toContain('authority.mayPublish()');
    expect(read).toContain("return { ok: false, reason: 'failed' }");
    expect(read).not.toContain('retryFedizenGet(');
  });
  test('join/leave/follow/unfollow guard real transport after budget admission', () => {
    const mutation = section('setMembership');
    expect(mutation).toContain('ownerBatch(userId, t)');
    expect(mutation).toContain('ownerWriteGuard(authority)');
    expect(mutation).toContain("fedizenSend)(t.access_token, 'POST', path, undefined, mayWrite)");
    expect((mutation.match(/await mayWrite\(\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(mutation).not.toContain('retryFedizenSend(');
    expect(handlers).toContain('assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId)');
  });
});
