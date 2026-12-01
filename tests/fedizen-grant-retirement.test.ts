import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  accountKey, grantSha256, isUsableAccountGrant, retireAccountGrant,
  validateAccountGrant, activateAccountGrantAfterConnect, resetRateLimitState,
} from '../src/lib/fedizen-rate-limit';
import { beginConnectionChange, hasOwnerGrantCapacity, rememberOwnerGrant, tokenFor, fedizenGet, fedizenSend, fedizenUpload } from '../src/lib/fedizen.server';
import { BonfireGraphQLError, requestBonfireGraphQL } from '../src/lib/bonfire-graphql.server';
import { fedizenInstanceBudget } from '../src/lib/fedizen-instance-budget';

const originalFetch = globalThis.fetch;
beforeEach(resetRateLimitState);
afterEach(() => { globalThis.fetch = originalFetch; });

const post = {
  id: '01GRANT', content: '<p>private owner state</p>',
  created_at: '2026-11-29T10:00:00Z',
  account: { id: '01OWNER', acct: 'author', display_name: 'Author' },
};

describe('old grant retirement after Fedizen disconnect', () => {
  test('atomically delete the canonical owner row before any slow remote OAuth revoke', () => {
    const code = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    const start = code.indexOf('export async function disconnect(userId: string)');
    const end = code.indexOf('/** Server-side schema projection', start);
    const body = code.slice(start, end);
    const atomic = body.indexOf("db.rpc('atlas_disconnect_fedizen_grant'");
    const remote = body.indexOf('await revokeFedizenToken(conn.access_token, apps)');
    expect(atomic).toBeGreaterThan(0);
    expect(remote).toBeGreaterThan(atomic);
    expect(body).not.toContain('await revokeFedizenToken(conn.access_token, await issuingApps');
  });

  test('full grant fingerprint is deterministic and cannot act as the raw OAuth bearer', async () => {
    const token = 'opaque-one-time-owner-grant';
    const digest = await grantSha256(token);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toContain(token);
    expect((await accountKey(token))).toBe(digest.slice(0, 32));
    expect(await grantSha256(token + '-different')).not.toBe(digest);
  });

  test('a late-start REST GET and write using the retired token do not reach the upstream', async () => {
    let networkCalls = 0;
    globalThis.fetch = mock(async () => {
      networkCalls++;
      return new Response(JSON.stringify(post), { status: 200 });
    }) as typeof fetch;
    const oldToken = 'old-fedizen-owner-grant';
    const hash = await accountKey(oldToken);
    retireAccountGrant(hash); // owner disconnect completed before first request
    expect(isUsableAccountGrant(hash)).toBe(false);
    expect((await fedizenGet(oldToken, '/api/v1/statuses/01GRANT')).status).toBe(401);
    expect((await fedizenSend(oldToken, 'POST', '/api/v1/statuses/01GRANT/favourite')).status).toBe(401);
    expect(networkCalls).toBe(0);
  });

  test('a late-start retired media upload never dispatches the bearer or returns an id', async () => {
    const token = 'upload-retired-owner-token';
    let networkCalls = 0;
    globalThis.fetch = mock(async () => {
      networkCalls++;
      return new Response(JSON.stringify({ id: '01GRANT' }), { status: 200 });
    }) as typeof fetch;
    retireAccountGrant(await accountKey(token));
    const out = await fedizenUpload(token, new Blob(['a'], { type: 'image/png' }), 'a.png', '', 1024);
    expect(out).toEqual({ status: 401 });
    expect(networkCalls).toBe(0);
  });

  test('a waiting read cannot dispatch an old grant after same-bearer reconnect', async () => {
    const token = 'read-owner-reissued-bearer';
    const oldReserve = fedizenInstanceBudget.reserve;
    let entered!: () => void, resume!: () => void;
    const began = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { resume = r; });
    let outbound = 0;
    globalThis.fetch = mock(async () => {
      outbound++;
      return new Response(JSON.stringify(post), { status: 200 });
    }) as typeof fetch;
    fedizenInstanceBudget.reserve = async (cls) => {
      const reservation = await oldReserve.call(fedizenInstanceBudget, cls);
      entered(); await gate;
      return reservation;
    };
    try {
      const pending = fedizenGet(token, '/api/v1/statuses/01GRANT');
      await began; // the read captured its pre-disconnect generation and is waiting for admission
      const key = await accountKey(token);
      retireAccountGrant(key);
      activateAccountGrantAfterConnect(key); // OAuth reissued exactly the same token
      resume();
      const result = await pending;
      expect(result.status).toBe(503);
      expect(result.data).toEqual([]);
      expect(outbound).toBe(0); // not even one stale upstream request may leave Atlas
      expect(fedizenInstanceBudget.snapshot().inWindow).toBe(0); // reservation refunded, not consumed
    } finally {
      resume();
      fedizenInstanceBudget.reserve = oldReserve;
    }
  });

  test('a 429 arriving while admission waits prevents a newly resumed GET', async () => {
    const token = 'read-owner-late-limit';
    const oldReserve = fedizenInstanceBudget.reserve;
    let entered!: () => void, resume!: () => void;
    const began = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { resume = r; });
    let outbound = 0;
    globalThis.fetch = mock(async () => {
      outbound++;
      return new Response(JSON.stringify(post), { status: 200 });
    }) as typeof fetch;
    fedizenInstanceBudget.reserve = async (cls) => {
      const reservation = await oldReserve.call(fedizenInstanceBudget, cls);
      entered(); await gate;
      return reservation;
    };
    try {
      const pending = fedizenGet(token, '/api/v1/statuses/01GRANT');
      await began;
      fedizenInstanceBudget.noteLimited(20_000); // another owner's response throttled the IP
      resume();
      expect(await pending).toMatchObject({ status: 429, data: [], failure: 'refused' });
      expect(outbound).toBe(0);
      expect(fedizenInstanceBudget.snapshot().inWindow).toBe(0); // cooldown must not burn quota
    } finally {
      resume();
      fedizenInstanceBudget.reserve = oldReserve;
    }
  });

  test('an in-flight REST write cannot publish an owner reply after disconnect', async () => {
    const token = 'running-write-owner-token';
    let started!: () => void, release!: () => void;
    const began = new Promise<void>(r => { started = r; });
    const gate = new Promise<void>(r => { release = r; });
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls++;
      started();
      await gate;
      return new Response(JSON.stringify({ id: '01GRANT', favourited: true }), { status: 200 });
    }) as typeof fetch;
    const pending = fedizenSend(token, 'POST', '/api/v1/statuses/01GRANT/favourite');
    await began;
    retireAccountGrant(await accountKey(token));
    release();
    expect(await pending).toEqual({ status: 401, data: null });
    expect(calls).toBe(1); // a mutation is never retried after an ambiguous commit
  });

  test('an in-flight media upload cannot return an attachment id after disconnect', async () => {
    const token = 'running-media-owner-token';
    let started!: () => void, release!: () => void;
    const began = new Promise<void>(r => { started = r; });
    const gate = new Promise<void>(r => { release = r; });
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls++;
      started();
      await gate;
      return new Response(JSON.stringify({ id: '01GRANT', preview_url: 'https://media.example/item' }), { status: 200 });
    }) as typeof fetch;
    const pending = fedizenUpload(token, new Blob(['a'], { type: 'image/png' }), 'a.png', 'alt', 1024);
    await began;
    retireAccountGrant(await accountKey(token));
    release();
    expect(await pending).toEqual({ status: 401 });
    expect(calls).toBe(1);
  });

  for (const operation of ['write', 'upload'] as const) {
    test(`an in-flight ${operation} 429 still holds other owners after grant retirement`, async () => {
      const oldToken = `running-${operation}-429-retired`;
      const anotherToken = `unrelated-owner-after-${operation}-429`;
      let started!: () => void;
      let release!: () => void;
      const began = new Promise<void>(resolve => { started = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      let outbound = 0;
      globalThis.fetch = mock(async () => {
        outbound++;
        started();
        await gate;
        return new Response('', { status: 429, headers: { 'retry-after': '20' } });
      }) as typeof fetch;

      const pending = operation === 'write'
        ? fedizenSend(oldToken, 'POST', '/api/v1/statuses/01GRANT/favourite')
        : fedizenUpload(oldToken, new Blob(['x'], { type: 'image/png' }), 'x.png', '', 1024);
      try {
        await began;
        // The old caller's data is no longer authorized, but Fedizen's
        // instance-wide 429 is still valid transport feedback for everyone.
        const oldKey = await accountKey(oldToken);
        retireAccountGrant(oldKey);
        activateAccountGrantAfterConnect(oldKey); // identical bearer, new consent
        release();
        expect(await pending).toMatchObject({ status: 401 });
        expect(fedizenInstanceBudget.snapshot().blockedMs).toBeGreaterThan(0);
        expect(outbound).toBe(1);

        const unrelated = await fedizenGet(anotherToken, '/api/v1/statuses/01GRANT');
        expect(unrelated).toMatchObject({ status: 429, data: [], failure: 'refused' });
        expect(outbound).toBe(1); // no second request during Retry-After
      } finally {
        release();
      }
    });
  }

  test('a previously captured token remains refused after a different grant is validated', async () => {
    let requests = 0;
    globalThis.fetch = mock(async () => {
      requests++;
      return new Response(JSON.stringify(post), { status: 200 });
    }) as typeof fetch;
    const old = 'old-connection', next = 'replacement-connection';
    retireAccountGrant(await accountKey(old));
    validateAccountGrant(await accountKey(next)); // freshly verified DB connection
    expect((await fedizenGet(old, '/api/v1/statuses/01GRANT')).status).toBe(401);
    expect((await fedizenGet(next, '/api/v1/statuses/01GRANT')).status).toBe(200);
    expect(requests).toBe(1);
  });

  test('only a newly verified owner connection can reactivate its exact token hash', async () => {
    const tokenHash = await accountKey('reconnected-owner');
    retireAccountGrant(tokenHash);
    expect(isUsableAccountGrant(tokenHash)).toBe(false);
    expect(validateAccountGrant(tokenHash)).toBe(false);
    expect(isUsableAccountGrant(tokenHash)).toBe(false);
    activateAccountGrantAfterConnect(tokenHash);
    expect(isUsableAccountGrant(tokenHash)).toBe(true);
    retireAccountGrant(tokenHash);
    expect(isUsableAccountGrant(tokenHash)).toBe(false);
  });

  test('owner transition fences late GET and writes BEFORE waiting for Fedizen revocation', async () => {
    const alice = 'late-owner-alpha', bob = 'unrelated-owner-bravo';
    const oldToken = 'owner-a-old-token', otherToken = 'owner-b-current-token', newToken = 'owner-a-new-consent-token';
    const oldKey = await accountKey(oldToken);
    const otherKey = await accountKey(otherToken);
    rememberOwnerGrant(alice, oldKey);
    rememberOwnerGrant(bob, otherKey);
    let requests = 0;
    globalThis.fetch = mock(async () => {
      requests++;
      return new Response(JSON.stringify(post), { status: 200 });
    }) as typeof fetch;

    const end = beginConnectionChange(alice);
    try {
      // This is the pre-revocation/pre-durable-delete interval. A handler
      // captured oldToken before the transition and begins its first GET now.
      expect(await tokenFor(alice)).toBeNull();
      expect(() => beginConnectionChange(alice)).toThrow('already in progress');
      expect((await fedizenGet(oldToken, '/api/v1/statuses/01GRANT')).status).toBe(401);
      expect((await fedizenSend(oldToken, 'POST', '/api/v1/statuses/01GRANT/favourite')).status).toBe(401);
      // Refusing A cannot stall or misattribute an unrelated owner B.
      expect((await fedizenGet(otherToken, '/api/v1/statuses/01GRANT')).status).toBe(200);
      expect(requests).toBe(1);
      expect(validateAccountGrant(oldKey)).toBe(false);
    } finally {
      end();
    }
    // A stale DB lookup still sees the old row after a simulated failed
    // revocation/deletion. It may NOT undo the local disconnect.
    expect(validateAccountGrant(oldKey)).toBe(false);
    expect((await fedizenGet(oldToken, '/api/v1/statuses/01GRANT')).status).toBe(401);
    // The user explicitly authorizes a new grant, successfully persisted.
    activateAccountGrantAfterConnect(await accountKey(newToken));
    expect((await fedizenGet(newToken, '/api/v1/statuses/01GRANT')).status).toBe(200);
    expect((await fedizenGet(oldToken, '/api/v1/statuses/01GRANT')).status).toBe(401);
    expect(requests).toBe(2);
  });

  test('a previously retired known token stays blocked after transition and connection cache expiry', async () => {
    const userId = 'ttl-owner-unique', hash = await accountKey('ttl-old-owner-bearer');
    rememberOwnerGrant(userId, hash);
    const end = beginConnectionChange(userId);
    end();
    expect(isUsableAccountGrant(hash)).toBe(false);
    // A fresh DB hit (including one after the ordinary 15s cache TTL)
    // cannot convert a retirement into a valid owner grant.
    expect(validateAccountGrant(hash)).toBe(false);
    expect(isUsableAccountGrant(hash)).toBe(false);
  });

  test('a full ledger rejects only the next owner, never evicting an active owner', () => {
    const active = new Map<string, string>([
      ['alice', 'alice-live-hash'], ['bob', 'bob-live-hash'],
    ]);
    expect(hasOwnerGrantCapacity(active, 'alice', 2)).toBe(true);
    expect(hasOwnerGrantCapacity(active, 'bob', 2)).toBe(true);
    expect(hasOwnerGrantCapacity(active, 'charlie', 2)).toBe(false);
    expect(active.get('alice')).toBe('alice-live-hash');
    expect(active.get('bob')).toBe('bob-live-hash');
  });

  test('GraphQL reads and mutations also refuse old grants before transport dispatch', async () => {
    const token = 'retired-graphql-grant';
    retireAccountGrant(await accountKey(token));
    let calls = 0;
    for (const operation of ['query', 'mutation'] as const) {
      await expect(requestBonfireGraphQL({
        document: operation === 'query' ? '{ me { id } }' : 'mutation { noop }',
        operation, accessToken: token,
        validate: data => data,
        fetchImpl: mock(async () => {
          calls++;
          return new Response(JSON.stringify({ data: { me: { id: '1' } } }));
        }) as typeof fetch,
      })).rejects.toMatchObject({ kind: 'http', status: 401 });
    }
    expect(calls).toBe(0);
    expect(new BonfireGraphQLError('http', 401).status).toBe(401);
  });

  test('an in-flight GraphQL query cannot become authorized again after a same-bearer reconnect', async () => {
    const token = 'reissued-grant-graphql';
    let started!: () => void, release!: () => void;
    const began = new Promise<void>(r => { started = r; });
    const gate = new Promise<void>(r => { release = r; });
    let calls = 0;
    const pending = requestBonfireGraphQL({
      document: '{ me { id } }', operation: 'query', accessToken: token,
      validate: data => data,
      fetchImpl: mock(async () => {
        calls++;
        started();
        await gate;
        return new Response(JSON.stringify({ data: { me: { id: 'old-private' } } }));
      }) as typeof fetch,
    });
    await began;
    const key = await accountKey(token);
    retireAccountGrant(key);
    activateAccountGrantAfterConnect(key); // a *new* consent with same bearer
    release();
    await expect(pending).rejects.toMatchObject({ kind: 'http', status: 401 });
    expect(calls).toBe(1);
  });

  test('an in-flight REST write cannot publish a result after same-bearer reconnect', async () => {
    const token = 'reissued-grant-rest';
    let started!: () => void, release!: () => void;
    const began = new Promise<void>(r => { started = r; });
    const gate = new Promise<void>(r => { release = r; });
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls++;
      started();
      await gate;
      return new Response(JSON.stringify({ id: '01GRANT', favourited: true }), { status: 200 });
    }) as typeof fetch;
    const pending = fedizenSend(token, 'POST', '/api/v1/statuses/01GRANT/favourite');
    await began;
    const key = await accountKey(token);
    retireAccountGrant(key);
    activateAccountGrantAfterConnect(key);
    release();
    expect(await pending).toEqual({ status: 401, data: null });
    expect(calls).toBe(1);
  });

  test('an in-flight media upload cannot publish an id after same-bearer reconnect', async () => {
    const token = 'reissued-grant-media';
    let started!: () => void, release!: () => void;
    const began = new Promise<void>(r => { started = r; });
    const gate = new Promise<void>(r => { release = r; });
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls++;
      started();
      await gate;
      return new Response(JSON.stringify({ id: '01GRANT' }), { status: 200 });
    }) as typeof fetch;
    const pending = fedizenUpload(token, new Blob(['x'], { type: 'image/png' }), 'x.png', '', 1024);
    await began;
    const key = await accountKey(token);
    retireAccountGrant(key);
    activateAccountGrantAfterConnect(key);
    release();
    expect(await pending).toEqual({ status: 401 });
    expect(calls).toBe(1);
  });

  test('a GraphQL query already in flight cannot hand owner data back after disconnect', async () => {
    const token = 'old-running-graphql-grant';
    let started!: () => void, release!: () => void;
    const began = new Promise<void>(r => { started = r; });
    const gate = new Promise<void>(r => { release = r; });
    let requests = 0;
    const pending = requestBonfireGraphQL({
      document: '{ me { id } }', operation: 'query', accessToken: token,
      validate: data => data,
      fetchImpl: mock(async () => {
        requests++;
        started();
        await gate;
        return new Response(JSON.stringify({ data: { me: { id: 'private' } } }));
      }) as typeof fetch,
    });
    await began;
    retireAccountGrant(await accountKey(token));
    release();
    await expect(pending).rejects.toMatchObject({ kind: 'http', status: 401 });
    expect(requests).toBe(1); // never retries a revoked grant
  });

  test('when tombstones overflow, unknown grants fail closed until fresh OAuth activation', () => {
    retireAccountGrant('old-grant');
    for (let n = 0; n < 5_100; n++) retireAccountGrant('retired-' + n);
    // 'old-grant' was evicted from the bounded tombstone table, but cannot
    // regain access merely because its retirement record was discarded.
    expect(isUsableAccountGrant('old-grant')).toBe(false);
    expect(isUsableAccountGrant('new-but-unverified')).toBe(false);
    expect(validateAccountGrant('new-but-unverified')).toBe(false);
    expect(isUsableAccountGrant('new-but-unverified')).toBe(false);
    activateAccountGrantAfterConnect('new-but-unverified');
    expect(isUsableAccountGrant('new-but-unverified')).toBe(true);
  });

  test('owner connection and GraphQL paths wire retirement to final authorized state', () => {
    const server = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    const graphql = readFileSync('src/lib/bonfire-graphql.server.ts', 'utf8');
    expect(server).toContain('if (!validateAccountGrant(key) || !rememberOwnerGrant(userId, key)) return null;');
    expect(server).toContain('activateAccountGrantAfterConnect(nextKey);');
    expect(server).toContain('const endChange = beginConnectionChange(userId);');
    expect(server).toContain("await db.rpc('atlas_disconnect_fedizen_grant',");
    expect(server).toContain('p_grant_sha256: await grantSha256(conn.access_token)');
    expect(server).not.toContain(".eq('access_token', conn.access_token)");
    const migration = readFileSync('supabase/migrations/20261129233000_fedizen_grant_atomic_disconnect.sql', 'utf8');
    expect(migration).toContain('SECURITY INVOKER');
    expect(migration).toContain('REVOKE ALL ON FUNCTION');
    expect(migration).toContain('TO service_role;');
    expect(migration).toContain('pg_catalog.sha256');
    expect(migration).not.toMatch(/^\s*SECURITY DEFINER\b/m);
    expect(server).toContain('if (previousGrant?.access_token) retireAccountGrant(await accountKey(previousGrant.access_token));');
    expect(server).toContain('if (conn?.access_token) retireAccountGrant(await accountKey(conn.access_token));');
    expect(server).toContain('isUsableAccountGrant(account)');
    expect(graphql).toContain('isCurrentGrantEpoch(account, grantEpoch)');
    expect(graphql).toContain('isUsableAccountGrant(account)');
  });
});
