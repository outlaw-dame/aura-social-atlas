import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  accountKey, forgetAccountReads, retireAccountGrant, resetRateLimitState,
  grantSha256,
} from '../src/lib/fedizen-rate-limit';
import {
  beginOwnerReadBatch, type OwnerGrantCheck,
} from '../src/lib/fedizen-owner-batch-witness.server';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const G1 = '33333333-3333-4333-8333-333333333333';
const G2 = '44444444-4444-4444-8444-444444444444';
const G3 = '55555555-5555-4555-8555-555555555555';

beforeEach(resetRateLimitState);
afterEach(resetRateLimitState);

describe('owner-bound SQL witness for private provider batches', () => {
  test('late-start previously cached bearer cannot dispatch after canonical disconnect', async () => {
    const live = new Map([[A, { hash: await grantSha256('old-owner-bearer'), generation: G1 }]]);
    const check: OwnerGrantCheck = async (id, hash, gen) =>
      live.get(id)?.hash === hash && live.get(id)?.generation === gen;
    const first = await beginOwnerReadBatch(A, { access_token: 'old-owner-bearer', cache_generation: G1 }, check, true);
    expect(first).not.toBeNull();
    live.delete(A); // Another process removes canonical row; issuer's token still works.
    const late = await beginOwnerReadBatch(A, { access_token: 'old-owner-bearer', cache_generation: G1 }, check, true);
    expect(late).toBeNull(); // zero upstream requests permitted by this batch
    expect(await first!.mayPublish()).toBe(false);
  });

  test('same-bearer reconsent creates a new authority, never resurrects old generation', async () => {
    const hash = await grantSha256('reissued-same-bearer');
    const live = new Map([[A, { hash, generation: G1 }]]);
    const check: OwnerGrantCheck = async (id, fingerprint, gen) =>
      live.get(id)?.hash === fingerprint && live.get(id)?.generation === gen;
    const old = await beginOwnerReadBatch(A, { access_token: 'reissued-same-bearer', cache_generation: G1 }, check, true);
    live.set(A, { hash, generation: G2 });
    expect(await old!.mayPublish()).toBe(false);
    expect(await beginOwnerReadBatch(A, { access_token: 'reissued-same-bearer', cache_generation: G1 }, check, true)).toBeNull();
    const current = await beginOwnerReadBatch(A, { access_token: 'reissued-same-bearer', cache_generation: G2 }, check, true);
    expect(await current!.mayPublish()).toBe(true);
  });

  test('owner binding isolates independent connected users even if bearer and generation match', async () => {
    const hash = await grantSha256('one-shared-value-for-adversarial-fixture');
    const live = new Map([[B, { hash, generation: G3 }]]);
    const check: OwnerGrantCheck = async (id, fingerprint, gen) =>
      live.get(id)?.hash === fingerprint && live.get(id)?.generation === gen;
    expect(await beginOwnerReadBatch(A, { access_token: 'one-shared-value-for-adversarial-fixture', cache_generation: G3 }, check, true)).toBeNull();
    const b = await beginOwnerReadBatch(B, { access_token: 'one-shared-value-for-adversarial-fixture', cache_generation: G3 }, check, true);
    expect(await b!.mayPublish()).toBe(true);
  });

  test('canonical SQL errors and ambiguous responses fail closed without a fallback', async () => {
    for (const check of [
      async () => { throw Error('SQL unavailable'); },
      async () => false,
      async () => undefined as unknown as boolean,
    ]) {
      expect(await beginOwnerReadBatch(A, { access_token: 'live', cache_generation: G1 }, check, true)).toBeNull();
    }
    expect(await beginOwnerReadBatch(A, { access_token: 'live', cache_generation: undefined }, async () => true, true)).toBeNull();
    expect(await beginOwnerReadBatch(A, { access_token: 'live', cache_generation: 'incorrect' }, async () => true, true)).toBeNull();
  });

  test('awaited SQL cannot resuscitate an epoch retired during network latency', async () => {
    const token = 'in-flight-owner';
    const key = await accountKey(token);
    let complete!: (ok: boolean) => void;
    let entered!: () => void;
    const began = new Promise<void>(resolve => { entered = resolve; });
    const checked = new Promise<boolean>(resolve => { complete = resolve; });
    const pending = beginOwnerReadBatch(A, { access_token: token, cache_generation: G1 }, async () => {
      entered();
      return checked;
    }, true);
    await began;
    forgetAccountReads(key);
    complete(true);
    expect(await pending).toBeNull();
  });

  test('after provider reply, local social mutation blocks publication regardless of valid SQL', async () => {
    const token = 'local-social-mutation';
    const batch = await beginOwnerReadBatch(A, { access_token: token, cache_generation: G1 }, async () => true, true);
    forgetAccountReads(await accountKey(token));
    expect(await batch!.mayPublish()).toBe(false);
  });

  test('locally retired bearer denies publication even if SQL is not yet deleted', async () => {
    const token = 'retired-owner';
    const batch = await beginOwnerReadBatch(A, { access_token: token, cache_generation: G1 }, async () => true, true);
    retireAccountGrant(await accountKey(token));
    expect(await batch!.mayPublish()).toBe(false);
    expect(await beginOwnerReadBatch(A, { access_token: token, cache_generation: G1 }, async () => true, true)).toBeNull();
  });

  test('a legitimate GraphQL mutation invalidates read epochs but not its owner grant', async () => {
    const token = 'mutation-with-uncached-profile';
    const key = await accountKey(token);
    const batch = await beginOwnerReadBatch(A, { access_token: token, cache_generation: G1 },
      async () => true, true);
    expect(batch).not.toBeNull();
    forgetAccountReads(key); // GraphQL mutation does this BEFORE dispatch and after reply.
    expect(await batch!.mayPublish()).toBe(false);
    expect(await batch!.mayWrite()).toBe(true); // Same grant, no false failed write.
  });

  test('same-bearer reconsent and disconnect also refuse late mutation responses', async () => {
    const token = 'mutation-revoked';
    const key = await accountKey(token);
    let authorized = true;
    const batch = await beginOwnerReadBatch(A, { access_token: token, cache_generation: G1 },
      async () => authorized, true);
    expect(batch).not.toBeNull();
    authorized = false; // Different replica deletes canonical owner row.
    expect(await batch!.mayWrite()).toBe(false);
    authorized = true;
    retireAccountGrant(key); // Local disconnect fences grant epochs, too.
    expect(await batch!.mayWrite()).toBe(false);
  });

  test('off-by-default version adds no SQL work, but still fences local read epochs', async () => {
    let reads = 0;
    const check = async () => { reads++; throw Error('must not run'); };
    const token = 'legacy-only';
    const batch = await beginOwnerReadBatch(A, { access_token: token }, check, false);
    expect(await batch!.mayPublish()).toBe(true);
    forgetAccountReads(await accountKey(token));
    expect(await batch!.mayPublish()).toBe(false);
    expect(reads).toBe(0);
  });

  test('five base feeds and the thread reader each have owner-bound publication fences', () => {
    const server = readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    const names = [
      'getFedizenMessages', 'getFedizenHome', 'getGroupedNotifications',
      'getFedizenHomePage', 'getFedizenHomeLatest',
    ];
    for (let i = 0; i < names.length; i++) {
      const section = server.slice(server.indexOf('export const ' + names[i] + ' ='));
      expect(section).toContain('beginOwnerReadBatch(context.userId, t)');
      expect(section).toContain('ownerBatch.mayPublish()');
    }
    // Five private feed readers plus syncTagRelays' newly guarded write admission.
    expect(server.match(/beginOwnerReadBatch\(context.userId, t\)/g)?.length).toBe(6);
    const relaySync = server.slice(server.indexOf('export const syncTagRelays ='), server.indexOf('export const getFedizenTagFeed ='));
    expect(relaySync).toContain('ownerWriteGuard(batch)');
    // The conversation reader has one pre-dispatch witness and two guarded
    // return branches (fresh post-only and fresh full context), not one.
    const thread = server.slice(server.indexOf('export const getFedizenThread ='),
      server.indexOf('/** People asking to follow you', server.indexOf('export const getFedizenThread =')));
    expect(thread).toContain('beginOwnerReadBatch(context.userId, c.grant)');
    expect(thread.match(/ownerBatch.mayPublish\(\)/g)?.length).toBe(2);
    expect(server.match(/ownerBatch.mayPublish\(\)/g)?.length).toBe(7);
    const latest = server.slice(server.indexOf('export const getFedizenHomeLatest ='));
    expect(latest).toContain('n?.status === 401 || n?.status === 403');
  });
});
