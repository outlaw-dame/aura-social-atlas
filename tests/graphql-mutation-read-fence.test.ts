import { beforeEach, afterEach, describe, expect, mock, test } from 'bun:test';
import { requestBonfireGraphQL } from '../src/lib/bonfire-graphql.server';
import { fedizenGet } from '../src/lib/fedizen.server';
import { resetRateLimitState } from '../src/lib/fedizen-rate-limit';

const realFetch = globalThis.fetch;
beforeEach(resetRateLimitState);
afterEach(() => { globalThis.fetch = realFetch; });

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
};
const status = (favourited: boolean) => ({
  id: '01GRAPH', content: '<p>post</p>',
  created_at: '2026-11-22T10:00:00Z',
  account: { id: '01AUTHOR', acct: 'artist', display_name: 'Artist' },
  favourited,
});
const mutation = (fetchImpl: typeof fetch) => requestBonfireGraphQL({
  operation: 'mutation',
  document: 'mutation AtlasTest { ok }',
  accessToken: 'owner-token',
  validate: (data: unknown) => data,
  fetchImpl,
});

describe('GraphQL mutation post-write cache and in-flight GET fencing', () => {
  test('a read completed during a successful mutation cannot remain cached afterward', async () => {
    const arrived = deferred(), commit = deferred();
    let changed = false, getCalls = 0, writes = 0;
    globalThis.fetch = mock(async () => {
      getCalls++;
      return new Response(JSON.stringify(status(changed)), { status: 200 });
    }) as typeof fetch;
    const writeFetch = mock(async () => {
      writes++;
      arrived.resolve();
      await commit.promise;
      changed = true;
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    }) as typeof fetch;
    const pending = mutation(writeFetch);
    await arrived.promise;
    const intermediate = await fedizenGet('owner-token', '/api/v1/statuses/01GRAPH');
    expect(intermediate.status).toBe(200);
    expect((intermediate.data[0] as { favourited: boolean }).favourited).toBe(false);
    commit.resolve();
    expect(await pending).toEqual({ ok: true });
    const fresh = await fedizenGet('owner-token', '/api/v1/statuses/01GRAPH');
    expect(fresh.status).toBe(200);
    expect((fresh.data[0] as { favourited: boolean }).favourited).toBe(true);
    expect(getCalls).toBe(2);
    expect(writes).toBe(1);
  });

  test('an uncertain mutation response also invalidates reads made during the attempt', async () => {
    const arrived = deferred(), release = deferred();
    let changed = false, reads = 0, writes = 0;
    globalThis.fetch = mock(async () => {
      reads++;
      return new Response(JSON.stringify(status(changed)), { status: 200 });
    }) as typeof fetch;
    const writeFetch = mock(async () => {
      writes++;
      arrived.resolve();
      await release.promise;
      changed = true; // remote commit succeeded but the reply was lost
      throw new TypeError('network lost after commit');
    }) as typeof fetch;
    const pending = mutation(writeFetch);
    await arrived.promise;
    expect((await fedizenGet('owner-token', '/api/v1/statuses/01GRAPH')).status).toBe(200);
    release.resolve();
    await expect(pending).rejects.toMatchObject({ kind: 'network' });
    const fresh = await fedizenGet('owner-token', '/api/v1/statuses/01GRAPH');
    expect((fresh.data[0] as { favourited: boolean }).favourited).toBe(true);
    expect(reads).toBe(2);
    expect(writes).toBe(1); // never auto-replay mutation
  });
});
