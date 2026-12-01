import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  accountKey, forgetAccountReads, grantSha256, retireAccountGrant,
} from '../src/lib/fedizen-rate-limit';
import {
  authorizedOwnerReadBatch, bodylessProviderDenial, type GrantWitness,
} from '../src/lib/durable-owner-grant.server';

const A = 'ed0d9bc4-b02c-49d4-8abf-b361d2ea281f';
const B = '9cfb51ac-0de2-4a7b-bec7-7a4ca4f1e85b';
const generation = 'c7188cb2-9a6e-4940-8e55-3f092b0357cb';

const captured = async (ownerId: string, bearer: string): Promise<GrantWitness> => ({
  mode: 'verified', ownerId, grantKey: await accountKey(bearer),
  generation, fullGrantSha256: await grantSha256(bearer),
});

describe('bounded owner-scoped private batch publication', () => {
  test('one witness per batch, not per post or request', async () => {
    let calls = 0, before = 0, after = 0;
    const result = await authorizedOwnerReadBatch(A, 'batch-one-' + A, async () => {
      calls++;
      return { posts: Array.from({ length: 20 }, (_, i) => ({ id: String(i) })) };
    }, {
      capture: async (owner, token) => { before++; return captured(owner, token); },
      confirm: async witness => { after++; return witness?.mode === 'verified'; },
    });
    expect(result.authorized).toBe(true);
    if (result.authorized) expect(result.value.posts).toHaveLength(20);
    expect({ before, calls, after }).toEqual({ before: 1, calls: 1, after: 1 });
  });


  test('provider 401/403 remain bodyless authoritative denials even after a failed SQL witness', async () => {
    for (const reason of ['expired', 'needs-permission'] as const) {
      const token = 'provider-denial-' + reason + A;
      let confirmations = 0;
      const result = await authorizedOwnerReadBatch(A, token,
        async () => ({ posts: [], error: reason }), {
          capture: captured,
          confirm: async () => { confirmations++; return false; },
          denialOf: bodylessProviderDenial,
        });
      expect(result).toEqual({ authorized: false, providerDenial: reason });
      expect(confirmations).toBe(0); // provider's negative is independently valid
    }
    expect(bodylessProviderDenial({ posts: [{ id: 'secret' }], error: 'expired' })).toBeNull();
    expect(bodylessProviderDenial({ posts: [], error: 'unavailable' })).toBeNull();
    expect(bodylessProviderDenial({ posts: [], error: 'rate-limited' })).toBeNull();
    expect(bodylessProviderDenial({ error: 'needs-permission', notices: [{ id: 'secret' }] })).toBeNull();
  });

  test('failed preflight means no provider egress and no fabricated 401', async () => {
    let requests = 0;
    const outcome = await authorizedOwnerReadBatch(A, 'owner-unverified-' + A,
      async () => { requests++; return { posts: [], error: 'expired' as const }; },
      { capture: async () => null, denialOf: bodylessProviderDenial });
    expect(outcome).toEqual({ authorized: false });
    expect(requests).toBe(0);
  });

  test('another worker revoked the owner before provider dispatch: zero requests', async () => {
    let calls = 0;
    const result = await authorizedOwnerReadBatch(A, 'batch-two-' + A,
      async () => { calls++; return { posts: [{ id: 'private' }] }; },
      { capture: async () => null, confirm: async () => true });
    expect(result).toEqual({ authorized: false });
    expect(calls).toBe(0);
  });

  test('another worker revoked while provider work was in flight', async () => {
    let end!: () => void;
    const pending = new Promise<void>(resolve => { end = resolve; });
    let entered!: () => void;
    const began = new Promise<void>(resolve => { entered = resolve; });
    const resultPromise = authorizedOwnerReadBatch(A, 'batch-three-' + A,
      async () => { entered(); await pending; return { posts: [{ id: 'private' }] }; },
      { capture: captured, confirm: async () => false });
    await began;
    end();
    expect(await resultPromise).toEqual({ authorized: false });
  });

  test('a local block or deletion during provider read prevents publish', async () => {
    const token = 'batch-four-' + A;
    const key = await accountKey(token);
    const result = await authorizedOwnerReadBatch(A, token,
      async () => {
        forgetAccountReads(key);
        return { posts: [{ id: 'blocked-private' }] };
      },
      { capture: captured, confirm: async () => true });
    expect(result).toEqual({ authorized: false, superseded: true });
  });

  test('a local write while the DB result is pending prevents publish', async () => {
    const token = 'batch-five-' + A;
    const key = await accountKey(token);
    let entered!: () => void, finish!: () => void;
    const began = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const resultPromise = authorizedOwnerReadBatch(A, token,
      async () => ({ posts: [{ id: 'private' }] }), {
        capture: captured,
        confirm: async () => { entered(); await wait; return true; },
      });
    await began;
    forgetAccountReads(key);
    finish();
    expect(await resultPromise).toEqual({ authorized: false, superseded: true });
  });

  test('same-bearer disconnect+reconnect in the same process retires captured read', async () => {
    const token = 'batch-six-' + A;
    const key = await accountKey(token);
    const result = await authorizedOwnerReadBatch(A, token,
      async () => {
        retireAccountGrant(key);
        return { posts: [{ id: 'private' }] };
      }, { capture: captured, confirm: async () => true });
    expect(result).toEqual({ authorized: false });
  });

  test('local mutation still requires one durable SQL check, then returns only superseded', async () => {
    const token = 'mutation-with-sql-' + A;
    const key = await accountKey(token);
    let checks = 0;
    const result = await authorizedOwnerReadBatch(A, token, async () => {
      forgetAccountReads(key);
      return { posts: [{ id: 'stale' }] };
    }, { capture: captured, confirm: async () => { checks++; return true; } });
    expect(result).toEqual({ authorized: false, superseded: true });
    expect(checks).toBe(1);
  });

  test('durable rejection dominates a concurrent content mutation', async () => {
    const token = 'mutation-plus-withdrawal-' + A;
    const key = await accountKey(token);
    let checks = 0;
    const result = await authorizedOwnerReadBatch(A, token, async () => {
      forgetAccountReads(key);
      return { posts: [{ id: 'secret' }] };
    }, { capture: captured, confirm: async () => { checks++; return false; } });
    expect(result).toEqual({ authorized: false });
    expect(checks).toBe(1);
  });

  test('one owner cannot reuse another owner witness', async () => {
    const rows = new Map([[A, 'alice'], [B, 'bob']]);
    let calls = 0;
    const result = await authorizedOwnerReadBatch(A, 'bob',
      async () => { calls++; return { conversations: ['secret'] }; }, {
        capture: async (owner) => rows.get(owner) === 'bob' ? captured(owner, 'bob') : null,
        confirm: async () => true,
      });
    expect(result.authorized).toBe(false);
    expect(calls).toBe(0);
  });

  test('private REST handlers require batch checks and never fall back to a retained private body', () => {
    const source = readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    for (const [start, end] of [
      ['getFedizenMessages', 'export type FedizenHome'],
      ['getFedizenHomePage', 'getFedizenHomeLatest'],
      ['getFedizenHomeLatest', 'Feed enrichment lives'],
      ['getFedizenSaved', 'Bookmark or unbookmark'],
      ['getFedizenLocal', 'A circle\'s feed'],
      ['getCircleFeed', 'What Fedizen takes'],
    ]) {
      const i = source.indexOf('export const ' + start + ' = ');
      const body = source.slice(i, source.indexOf(end, i));
      expect(i).toBeGreaterThan(-1);
      expect(body).toContain('authorizedOwnerReadBatch(context.userId,');
      expect(body).toContain("batch.authorized ? batch.value :");
      // Exact typed protocol: bodyless 401/403 is retained while a failed
      // owner witness produces the separate cache-evicting error.
      expect(body).toContain("batch.providerDenial ?? 'authorization-unverified'");
      expect(body).toContain('denialOf: bodylessProviderDenial');
      expect(body).not.toContain('keptHome');
      expect(body).not.toContain('savedAt:');
    }
    const older = source.slice(source.indexOf('export const getFedizenHomePage'),
      source.indexOf('export const getFedizenHomeLatest'));
    expect(older).toContain('{ freshProvider: true }');
    const local = source.slice(source.indexOf('export const getFedizenLocal'),
      source.indexOf('export const getCircleFeed'));
    expect(local).toContain("'/api/v1/timelines/local?limit=20'");
    expect(local).toContain("data.max, true");
  });
});
