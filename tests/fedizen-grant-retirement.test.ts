import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  accountKey, isUsableAccountGrant, retireAccountGrant,
  validateAccountGrant, resetRateLimitState,
} from '../src/lib/fedizen-rate-limit';
import { fedizenGet, fedizenSend } from '../src/lib/fedizen.server';
import { BonfireGraphQLError, requestBonfireGraphQL } from '../src/lib/bonfire-graphql.server';

const originalFetch = globalThis.fetch;
beforeEach(resetRateLimitState);
afterEach(() => { globalThis.fetch = originalFetch; });

const post = {
  id: '01GRANT', content: '<p>private owner state</p>',
  created_at: '2026-11-29T10:00:00Z',
  account: { id: '01OWNER', acct: 'author', display_name: 'Author' },
};

describe('old grant retirement after Fedizen disconnect', () => {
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
    validateAccountGrant(tokenHash);
    expect(isUsableAccountGrant(tokenHash)).toBe(true);
    retireAccountGrant(tokenHash);
    expect(isUsableAccountGrant(tokenHash)).toBe(false);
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

  test('when tombstones overflow, unknown grants fail closed until DB-validated', () => {
    retireAccountGrant('old-grant');
    for (let n = 0; n < 5_100; n++) retireAccountGrant('retired-' + n);
    // 'old-grant' was evicted from the bounded tombstone table, but cannot
    // regain access merely because its retirement record was discarded.
    expect(isUsableAccountGrant('old-grant')).toBe(false);
    expect(isUsableAccountGrant('new-but-unverified')).toBe(false);
    validateAccountGrant('new-but-unverified');
    expect(isUsableAccountGrant('new-but-unverified')).toBe(true);
  });

  test('owner connection and GraphQL paths wire retirement to final authorized state', () => {
    const server = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    const graphql = readFileSync('src/lib/bonfire-graphql.server.ts', 'utf8');
    expect(server).toContain('validateAccountGrant(key)');
    expect(server.match(/retireAccountGrant\(await accountKey\(/g)?.length).toBe(3);
    expect(server).toContain('isUsableAccountGrant(account)');
    expect(graphql).toContain('isUsableAccountGrant(account)');
  });
});
