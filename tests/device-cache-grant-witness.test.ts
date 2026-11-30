import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { validGrantGeneration } from '../src/lib/device-feed-cache';

const file = (name: string) => readFileSync(name, 'utf8');

describe('browser feed cache is bound to the exact current OAuth grant', () => {
  test('a new same-handle grant cannot share the old disk partition', () => {
    const old = 'f74cc6d6-37d1-4468-8b27-6bde6ce93962';
    const next = '95f9cb4d-6441-4787-b7a4-87103216e048';
    expect(validGrantGeneration(old)).toBe(true);
    expect(validGrantGeneration(next)).toBe(true);
    expect(old).not.toBe(next);
    for (const bad of [null, undefined, '', 'reader@fedizen.net', '00000000-0000-0000-0000-000000000000']) {
      expect(validGrantGeneration(bad)).toBe(false);
    }
    const disk = file('src/lib/device-feed-cache.ts');
    expect(disk).toContain('found.value.grantGeneration !== grantGeneration');
    expect(disk).toContain('found.value.grantGeneration === grantGeneration');
    expect(disk).toContain('feedStore.put({ uid, feed, ownerHandle, grantGeneration, savedAt, data }');
    expect(disk).toContain('postStore.put({ uid, statusId: id, ownerHandle, grantGeneration, savedAt, post: candidate })');
  });

  test('the status read is authenticated, fresh, and independent of process token cache', () => {
    const funcs = file('src/lib/fedizen.functions.ts');
    const start = funcs.indexOf('export const getFedizenDeviceCacheStatus = ');
    const end = funcs.indexOf('export const startFedizenConnect = ', start);
    expect(start).toBeGreaterThan(-1);
    const route = funcs.slice(start, end);
    expect(route).toContain('middleware([requireSupabaseAuth])');
    expect(route).toContain('deviceCacheConnection(context.userId)');
    expect(route).toContain('expectedAtlasUserId');
    expect(route).toContain('assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId)');
    const hook = file('src/components/social/useDeviceFeedCache.ts');
    expect(hook).toContain('statusRef.current({ data: { expectedAtlasUserId: uid } })');
    expect(route).not.toContain('access_token');
    expect(route).not.toContain('tokenFor(');

    const backend = file('src/lib/fedizen.server.ts');
    const begin = backend.indexOf('export async function deviceCacheConnection(');
    const finish = backend.indexOf('const CONNECTION_MS', begin);
    const read = backend.slice(begin, finish);
    expect(read).toContain(".select('access_token, account_handle, scope, cache_generation')");
    expect(read).toContain('!isUsableAccountGrant(key)');
    expect(read).toContain('changingConnections.has(userId)');
    expect(read).toContain('ownerGrantKeys.get(userId)');
    expect(read).toContain("eq('user_id', userId)");
    expect(read).not.toContain("tokenFor(");
    expect(read).not.toContain("select('*')");
  });

  test('a completed OAuth exchange rotates the nonce even with identical bearer and scopes', () => {
    const server = file('src/lib/fedizen.server.ts');
    const start = server.indexOf('export async function finishConnect(');
    const end = server.indexOf('export async function connectionFor(', start);
    const finish = server.slice(start, end);
    expect(finish).toContain('const cacheGeneration = crypto.randomUUID()');
    expect(finish).toContain('cache_generation: cacheGeneration');
    expect(finish).toContain('missingOptionalFedizenConnectionColumn(saveError)');
    expect(finish).not.toContain("saveError?.code === '42703'");
    const migration = file('supabase/migrations/20261130131540_fedizen_device_cache_generation.sql');
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS cache_generation uuid NOT NULL DEFAULT gen_random_uuid()');
    expect(migration).toContain('BEFORE UPDATE ON public.fedizen_connections');
    expect(migration).toContain('NEW.scope IS DISTINCT FROM OLD.scope');
  });

  test('the browser refuses disk hydration before its new grant migration is applied', () => {
    const hook = file('src/components/social/useDeviceFeedCache.ts');
    expect(hook).toContain('getFedizenDeviceCacheStatus');
    expect(hook).toContain('validGrantGeneration(status.cacheGeneration)');
    expect(hook).toContain('previousOwner.generation !== generation');
    expect(hook).toContain('handle && generation && fenceVersion !== null');
  });
});
