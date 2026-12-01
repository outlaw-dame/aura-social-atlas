import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { authorizedOwnerReadBatch, type GrantWitness } from '../src/lib/durable-owner-grant.server';
import { accountKey, forgetAccountReads, grantSha256 } from '../src/lib/fedizen-rate-limit';
import {
  nativeAuthorizedOwnerBatch, type NativeOwnerBatchDependencies,
} from '../src/lib/bonfire-native-owner-authority.server';

const ALICE = '8e971c1d-885c-473a-a44b-fced9ef342f2';
const BOB = 'cb37c0a7-8af4-40f3-a9d4-247db0b66872';

describe('native Bonfire owner-grant authorization, server-only', () => {
  test('no owner or missing connection never reaches GraphQL', async () => {
    let reads = 0, graph = 0;
    const deps: NativeOwnerBatchDependencies = {
      readGrant: async () => { reads++; return null; },
      authorizedBatch: async (_owner, _bearer, run) => {
        graph++; return { authorized: true, value: await run() };
      },
    };
    const run = async () => { graph++; return { posts: [{ id: 'private' }] }; };
    expect(await nativeAuthorizedOwnerBatch('', run, deps)).toEqual({ kind: 'authorization-unverified' });
    expect(reads).toBe(0);
    expect(await nativeAuthorizedOwnerBatch(ALICE, run, deps)).toEqual({ kind: 'disconnected' });
    expect({ reads, graph }).toEqual({ reads: 1, graph: 0 });
  });

  test('owner is derived from the caller and a different bearer never reaches Me', async () => {
    const tokens = new Map([[ALICE, 'alice-token'], [BOB, 'bob-token']]);
    let nativeMe = 0;
    const deps: NativeOwnerBatchDependencies = {
      readGrant: async owner => ({ access_token: tokens.get(owner) ?? '' }),
      authorizedBatch: async (owner, token, run) => {
        if (tokens.get(owner) !== token || owner !== ALICE) return { authorized: false };
        return { authorized: true, value: await run() };
      },
    };
    const alice = await nativeAuthorizedOwnerBatch(ALICE, async () => {
      nativeMe++; return { viewer: 'alice' };
    }, deps);
    const bob = await nativeAuthorizedOwnerBatch(BOB, async () => {
      nativeMe++; return { viewer: 'bob' };
    }, deps);
    expect(alice).toEqual({ kind: 'ok', value: { viewer: 'alice' } });
    expect(bob).toEqual({ kind: 'authorization-unverified' });
    expect(nativeMe).toBe(1);
  });

  test('20 REST status hydration reads and one GraphQL feed use ONE batch witness', async () => {
    let preflight = 0, postflight = 0, graph = 0, rest = 0;
    const deps: NativeOwnerBatchDependencies = {
      readGrant: async () => ({ access_token: 'alice-token' }),
      authorizedBatch: async (_owner, _token, run) => {
        preflight++;
        const value = await run();
        postflight++;
        return { authorized: true, value };
      },
    };
    const result = await nativeAuthorizedOwnerBatch(ALICE, async () => {
      graph++;
      const posts = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
        rest++; return { id: String(i) };
      }));
      return { posts };
    }, deps);
    expect(result.kind).toBe('ok');
    expect({ preflight, postflight, graph, rest }).toEqual({
      preflight: 1, postflight: 1, graph: 1, rest: 20,
    });
  });

  test('revocation while REST hydration is pending withholds the whole native snapshot', async () => {
    let hydrated!: () => void;
    const wait = new Promise<void>(resolve => { hydrated = resolve; });
    let entered!: () => void;
    const began = new Promise<void>(resolve => { entered = resolve; });
    let active = true;
    const deps: NativeOwnerBatchDependencies = {
      readGrant: async () => ({ access_token: 'alice-token' }),
      authorizedBatch: async (_owner, _bearer, run) => {
        const value = await run();
        return active ? { authorized: true, value } : { authorized: false };
      },
    };
    const pending = nativeAuthorizedOwnerBatch(ALICE, async () => {
      entered();
      await wait;
      return { posts: [{ id: 'old-private' }], notices: [{ id: 'private-notice' }] };
    }, deps);
    await began;
    active = false;
    hydrated();
    expect(await pending).toEqual({ kind: 'authorization-unverified' });
  });

  test('database outage does not authorize a stale native body', async () => {
    const deps: NativeOwnerBatchDependencies = {
      readGrant: async () => { throw Error('DB unavailable'); },
      authorizedBatch: async () => { throw Error('unexpected dispatch'); },
    };
    expect(await nativeAuthorizedOwnerBatch(ALICE, async () => ({ posts: [{ id: 'secret' }] }), deps))
      .toEqual({ kind: 'authorization-unverified' });
    // The native UI must evict cached owner bodies, not preserve them as if
    // Fedizen had returned a harmless transient GraphQL 503.
  });


  test('native content mutation is transient and same grant may refresh successfully', async () => {
    const token = 'native-content-' + ALICE;
    const key = await accountKey(token);
    let confirms = 0;
    const deps: NativeOwnerBatchDependencies = {
      readGrant: async () => ({ access_token: token }),
      authorizedBatch: (owner, bearer, run) => authorizedOwnerReadBatch(owner, bearer, run, {
        capture: async (): Promise<GrantWitness> => ({
          mode: 'verified', ownerId: owner, grantKey: key,
          generation: '5b04749e-273e-43e3-bcfb-a8ab624cb5df',
          fullGrantSha256: await grantSha256(bearer),
        }),
        confirm: async () => { confirms++; return true; },
      }),
    };
    const stale = await nativeAuthorizedOwnerBatch(ALICE, async () => {
      forgetAccountReads(key);
      return { posts: [{ id: 'private-before-write' }] };
    }, deps);
    expect(stale).toEqual({ kind: 'unavailable' });
    expect(confirms).toBe(1);
    const fresh = await nativeAuthorizedOwnerBatch(ALICE,
      async () => ({ posts: [{ id: 'fresh' }] }), deps);
    expect(fresh).toEqual({ kind: 'ok', value: { posts: [{ id: 'fresh' }] } });
  });

  test('native content mutation plus DB withdrawal does not become a harmless outage', async () => {
    const token = 'native-denied-' + ALICE;
    const key = await accountKey(token);
    const deps: NativeOwnerBatchDependencies = {
      readGrant: async () => ({ access_token: token }),
      authorizedBatch: (owner, bearer, run) => authorizedOwnerReadBatch(owner, bearer, run, {
        capture: async () => ({
          mode: 'verified', ownerId: owner, grantKey: key,
          generation: '5b04749e-273e-43e3-bcfb-a8ab624cb5df',
          fullGrantSha256: await grantSha256(bearer),
        }),
        confirm: async () => false,
      }),
    };
    const result = await nativeAuthorizedOwnerBatch(ALICE, async () => {
      forgetAccountReads(key); return { posts: [{ id: 'private' }] };
    }, deps);
    expect(result).toEqual({ kind: 'authorization-unverified' });
  });

  test('new native post previews are synchronously scoped to exact owner and cache epoch', () => {
    const reader = readFileSync('src/components/social/useNativeNewPosts.ts', 'utf8');
    expect(reader).toContain('useSyncExternalStore(subscribeEpoch, readEpoch, () => 0)');
    expect(reader).toContain('pending.ownerId === id && pending.epoch === ownerEpoch');
    expect(reader).toContain('const visible = useShownPosts(currentPending.posts)');
    expect(reader).toContain('state.current = { shown, pending: currentPending }');
    expect(reader).toContain('const same = w.ownerId === id && w.epoch === requestEpoch');
    expect(reader).toContain('deviceCacheEpoch(id) !== requestEpoch');
    expect(reader).toContain('activeOwner.current !== id || deviceCacheEpoch(id) !== epoch');
    expect(reader).toContain('gap: currentPending.gap');
  });

  test('all four native endpoint families gate the entire identity + feed + REST read', () => {
    const fn = readFileSync('src/lib/bonfire-private.functions.ts', 'utf8');
    const server = readFileSync('src/lib/bonfire-native-owner-authority.server.ts', 'utf8');
    expect(fn).toContain("await import('./bonfire-native-owner-authority.server')");
    expect(server).toContain('authorizedBatch: authorizedOwnerReadBatch');
    expect(server).toContain('deps.authorizedBatch(ownerId, grant.access_token, read)');
    expect(server).toContain("if (!grant?.access_token) return { kind: 'disconnected' }");
    for (const [endpoint, next] of [
      ['getNativeBonfireSnapshot', 'getNativeBonfireHomeContinuation'],
      ['getNativeBonfireHomeContinuation', 'getNativeHomeDetails'],
      ['getNativeHomeDetails', 'getNativeBonfireHomeLatest'],
      ['getNativeBonfireHomeLatest', 'END_OF_FILE'],
    ]) {
      const start = fn.indexOf('export const ' + endpoint + ' = ');
      expect(start).toBeGreaterThan(-1);
      const end = next === 'END_OF_FILE' ? fn.length : fn.indexOf('export const ' + next + ' = ', start);
      const body = fn.slice(start, end);
      expect(body).toContain('assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId)');
      expect(body).toContain("nativeBonfireReadEnabled(process.env['ATLAS_BONFIRE_NATIVE_GRAPHQL_READS'])");
      expect(body).toContain('nativeAuthorizedOwnerBatch(context.userId,');
      expect(body).toContain('verifiedNativeBonfireConnection(data.expectedAtlasUserId, context.userId)');
      expect(body.indexOf('nativeAuthorizedOwnerBatch(context.userId,')).toBeLessThan(
        body.indexOf('verifiedNativeBonfireConnection(data.expectedAtlasUserId, context.userId)'));
      expect(body).toContain("batch.kind === 'ok' ? batch.value");
      expect(body).toContain("batch.kind === 'ok' ? batch.value");
    }
  });
});
