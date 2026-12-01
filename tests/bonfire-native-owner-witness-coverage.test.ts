import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = (path: string) => readFileSync(path, 'utf8');
function segment(code: string, start: string, end?: string): string {
  const first = code.indexOf(start);
  expect(first, 'missing handler '+start).toBeGreaterThanOrEqual(0);
  const last = end ? code.indexOf(end, first + start.length) : code.length;
  expect(last).toBeGreaterThan(first);
  return code.slice(first, last);
}

describe('native GraphQL owner publication fences in every response handler', () => {
  test('the linked owner is checked before private Me, then rechecked after Me', () => {
    const src = source('src/lib/bonfire-verified-connection.server.ts');
    expect(src).toContain('const ownerBatch = await beginOwnerBatch(authenticatedAtlasUserId, connection)');
    expect(src.indexOf('const ownerBatch = await beginOwnerBatch')).toBeLessThan(src.indexOf('dependencies.readMe(connection.access_token)'));
    expect(src.indexOf('await ownerBatch.mayPublish()')).toBeGreaterThan(src.indexOf('dependencies.readMe(connection.access_token)'));
    expect(src).toContain('    ownerBatch,');
    expect(src).not.toContain('dependencies.beginOwnerBatch ?? (() =>');
  });

  test('all four private native Home/notification/detail readers recheck before publishing', () => {
    const src = source('src/lib/bonfire-private.functions.ts');
    const handlers = [
      ['getNativeBonfireSnapshot', 'getNativeBonfireHomeContinuation'],
      ['getNativeBonfireHomeContinuation', 'getNativeHomeDetails'],
      ['getNativeHomeDetails', 'getNativeBonfireHomeLatest'],
      ['getNativeBonfireHomeLatest', null],
    ] as const;
    for (const [name, next] of handlers) {
      const body = segment(src, 'export const ' + name + ' =', next ? 'export const '+next+' =' : undefined);
      expect(body).toContain('await connection.ownerBatch.mayPublish()');
      expect(body).toContain("status: 'authorization-required'");
      expect(body).toContain("if (connection.status !== 'available')");
    }
    expect(src.match(/connection\.ownerBatch\.mayPublish\(\)/g)?.length).toBe(4);
  });

  test('native profile and post detail both withhold bodies after owner revoke', () => {
    const s = source('src/lib/bonfire-detail.functions.ts');
    expect(s.match(/connection\.ownerBatch\.mayPublish\(\)/g)?.length).toBe(2);
    expect(s).toContain("return { ...base, status: 'authorization-required' };");
  });

  test('profile GET is fenced, profile/image/server-block writes check before and after', () => {
    const s = source('src/lib/fedizen-profile.functions.ts');
    const read = segment(s, 'export const getMyFedizenProfile =', 'export const saveMyFedizenProfile =');
    expect(read).toContain('await c.ownerBatch.mayPublish()');
    for (const [name, next] of [
      ['saveMyFedizenProfile','saveMyFedizenProfileImage'],
      ['saveMyFedizenProfileImage','blockFedizenServer'],
      ['blockFedizenServer',null],
    ] as const) {
      const section = segment(s, 'export const '+name+' =', next ? 'export const '+next+' =' : undefined);
      const matches = section.match(/c\.ownerBatch\.mayWrite\(\)/g) ?? [];
      expect(matches.length, name).toBe(2);
    }
    expect(s.match(/c\.ownerBatch\.mayWrite\(\)/g)?.length).toBe(6);
  });
});
