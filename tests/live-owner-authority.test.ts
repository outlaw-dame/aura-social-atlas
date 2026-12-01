import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  currentLiveOwnerAuthority, liveGrantMatches, liveMayPublish,
  liveOwnerDeps, type LiveOwnerAuthority,
} from '../src/lib/live-owner-authority.server';
import { grantSha256 } from '../src/lib/fedizen-rate-limit';
import { beginOwnerReadBatch } from '../src/lib/fedizen-owner-batch-witness.server';
import {
  _resetHubs, authorizedTouchHub, hubDeps, hubFor, readyHubFor, touchHub, releaseOnEnd,
} from '../src/lib/live-hub.server';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const G1 = '33333333-3333-4333-8333-333333333333';
const G2 = '44444444-4444-4444-8444-444444444444';
const G3 = '55555555-5555-4555-8555-555555555555';
const cfg = { base: 'http://streams.internal/v1/stream', token: 'stream-secret' };
type Row = { access_token: string; cache_generation: string; fingerprint: string };
const rows = new Map<string, Row>();
const saved = {
  enabled: liveOwnerDeps.enabled, connection: liveOwnerDeps.connection,
  begin: liveOwnerDeps.begin, fingerprint: liveOwnerDeps.fingerprint,
  open: hubDeps.open, stream: hubDeps.stream,
};
const priorFlag = process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'];
let checks = 0;
const row = async (token: string, generation: string): Promise<Row> =>
  ({ access_token: token, cache_generation: generation, fingerprint: await grantSha256(token) });

beforeEach(async () => {
  rows.clear(); checks = 0;
  rows.set(A, await row('A-private-bearer', G1));
  rows.set(B, await row('B-private-bearer', G3));
  process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'] = 'verified';
  liveOwnerDeps.enabled = () => true;
  liveOwnerDeps.connection = (async uid => rows.get(uid) ?? null) as typeof saved.connection;
  liveOwnerDeps.begin = (async (uid: string, conn: { access_token: string; cache_generation?: string | null }) => {
    checks++;
    const expected = rows.get(uid);
    if (!expected || expected.access_token !== conn.access_token ||
        expected.cache_generation !== conn.cache_generation) return null;
    const fingerprint = await grantSha256(conn.access_token);
    const witness = async () => {
      checks++;
      const actual = rows.get(uid);
      return actual?.fingerprint === fingerprint && actual.cache_generation === conn.cache_generation;
    };
    return { mayPublish: witness, mayWrite: witness };
  }) as typeof beginOwnerReadBatch;
  let next = 0;
  hubDeps.open = (() => () => {}) as typeof saved.open;
  hubDeps.stream = (() => ({
    create: async () => undefined,
    append: async () => undefined,
    close: async () => ({ finalOffset: String(++next) }),
  })) as unknown as typeof saved.stream;
});

afterEach(() => {
  _resetHubs();
  Object.assign(liveOwnerDeps, {
    enabled: saved.enabled, connection: saved.connection,
    begin: saved.begin, fingerprint: saved.fingerprint,
  });
  hubDeps.open = saved.open;
  hubDeps.stream = saved.stream;
  if (priorFlag === undefined) delete process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'];
  else process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'] = priorFlag;
});

describe('canonical owner-bound live stream authority', () => {
  test('different replicas see the same committed withdrawal before a new replay read', async () => {
    const a = await currentLiveOwnerAuthority(A);
    const b = await currentLiveOwnerAuthority(B);
    expect(a?.generation).toBe(G1);
    expect(b?.generation).toBe(G3);
    const oldHub = hubFor(cfg, A, a!);
    const otherHub = hubFor(cfg, B, b!);
    expect(touchHub(A, oldHub.id, a!)).toBe(true);
    rows.delete(A); // canonical SQL row deleted by another worker
    expect(await currentLiveOwnerAuthority(A)).toBeNull(); // no replay admission
    expect(await liveMayPublish(a!)).toBe(false); // in-flight delivery denied
    expect(await liveMayPublish(b!)).toBe(true);
    expect(touchHub(B, otherHub.id, b!)).toBe(true);
    expect(touchHub(B, oldHub.id, b!)).toBe(false);
    expect(checks).toBeGreaterThanOrEqual(4);
  });

  test('same bearer reconsented under a different generation cannot reuse retained old stream', async () => {
    const old = await currentLiveOwnerAuthority(A);
    const first = hubFor(cfg, A, old!);
    rows.set(A, await row('A-private-bearer', G2));
    const renewed = await currentLiveOwnerAuthority(A);
    expect(renewed?.generation).toBe(G2);
    expect(await liveMayPublish(old!)).toBe(false);
    expect(touchHub(A, first.id, renewed!)).toBe(false);
    const second = hubFor(cfg, A, renewed!);
    expect(second.id).not.toBe(first.id);
    expect(touchHub(A, first.id, old!)).toBe(false);
    expect(touchHub(A, second.id, renewed!)).toBe(true);
  });

  test('a local read-epoch mutation retires stale retained hubs despite unchanged OAuth consent', async () => {
    const original = await currentLiveOwnerAuthority(A);
    const first = hubFor(cfg, A, original!);
    // A local moderation/write action invalidates a prior read epoch but not
    // the OAuth grant. A new request can correctly authorize fresh content.
    original!.mayPublish = async () => false;
    const fresh = await currentLiveOwnerAuthority(A);
    expect(await liveMayPublish(fresh!)).toBe(true);
    const next = await readyHubFor(cfg, A, 100, fresh!);
    expect(next).not.toBeNull();
    expect(next!.id).not.toBe(first.id);
    expect(touchHub(A, first.id, fresh!)).toBe(false);
    expect(touchHub(A, next!.id, fresh!)).toBe(true);
  });

  test('an old hub URL is denied after local read-epoch invalidation even when the grant did not change', async () => {
    const aBefore = await currentLiveOwnerAuthority(A);
    const bBefore = await currentLiveOwnerAuthority(B);
    const oldA = hubFor(cfg, A, aBefore!);
    const liveB = hubFor(cfg, B, bBefore!);
    expect(await authorizedTouchHub(A, oldA.id, aBefore!)).toBe(true);

    // Local block/mute/profile mutation changes the read epoch, *not* the
    // Fedizen bearer or consent-generation stored in canonical PostgreSQL.
    aBefore!.mayPublish = async () => false;
    const aAfter = await currentLiveOwnerAuthority(A);
    expect(aAfter?.generation).toBe(aBefore?.generation);
    expect(aAfter?.fingerprint).toBe(aBefore?.fingerprint);
    expect(await authorizedTouchHub(A, oldA.id, aAfter!)).toBe(false);
    expect(touchHub(A, oldA.id, aAfter!)).toBe(false);
    expect(await authorizedTouchHub(B, liveB.id, bBefore!)).toBe(true);
  });

  test('an in-flight old hub witness cannot reauthorize after another worker withdraws its ID', async () => {
    const a = await currentLiveOwnerAuthority(A);
    const b = await currentLiveOwnerAuthority(B);
    const old = hubFor(cfg, A, a!);
    const other = hubFor(cfg, B, b!);
    let resolve!: (ok: boolean) => void;
    a!.mayPublish = () => new Promise<boolean>(r => { resolve = r; });
    const pending = authorizedTouchHub(A, old.id, a!);
    expect(typeof resolve).toBe('function');
    // A disconnect or moderation write on this replica closed the hub
    // after SQL admission began but before the witness returned.
    const { closeHubForOwner } = await import('../src/lib/live-hub.server');
    expect(closeHubForOwner(A)).toBe(true);
    resolve(true);
    expect(await pending).toBe(false);
    expect(await authorizedTouchHub(B, other.id, b!)).toBe(true);
  });

  test('exact captured token and generation, not merely a current owner ID, authorize upstream', async () => {
    const a = await currentLiveOwnerAuthority(A);
    expect(await liveGrantMatches(a!, rows.get(A)!)).toBe(true);
    expect(await liveGrantMatches(a!, rows.get(B)!)).toBe(false);
    expect(await liveGrantMatches(a!, await row('A-private-bearer', G2))).toBe(false);
    expect(await liveGrantMatches(a!, await row('different-token', G1))).toBe(false);
    const b = await currentLiveOwnerAuthority(B);
    expect(await liveGrantMatches(b!, rows.get(A)!)).toBe(false);
  });

  test('SQL denial, outage, missing consent and malformed witness fail closed', async () => {
    rows.delete(A);
    expect(await currentLiveOwnerAuthority(A)).toBeNull();
    liveOwnerDeps.begin = (async () => { throw Error('DB unavailable'); }) as typeof beginOwnerReadBatch;
    expect(await currentLiveOwnerAuthority(B)).toBeNull();
    liveOwnerDeps.begin = (async () => null) as typeof beginOwnerReadBatch;
    expect(await currentLiveOwnerAuthority(B)).toBeNull();
    const malformed: LiveOwnerAuthority = {
      generation: G3, fingerprint: rows.get(B)!.fingerprint,
      mayPublish: async () => undefined as unknown as boolean,
    };
    expect(await liveMayPublish(malformed)).toBe(false);
    expect(() => hubFor(cfg, B)).toThrow('Canonical live owner grant required');
  });

  test('off mode performs no Fedizen connection lookup or SQL work', async () => {
    liveOwnerDeps.enabled = () => false;
    liveOwnerDeps.connection = (async () => { throw Error('unexpected lookup'); }) as typeof saved.connection;
    const v = await currentLiveOwnerAuthority(A);
    expect(v).not.toBeNull();
    expect(v!.fingerprint).toBeNull();
    expect(await liveMayPublish(v!)).toBe(true);
    expect(checks).toBe(0);
  });

  test('every retained stream chunk is checked and buffered private bytes are discarded on withdrawal', async () => {
    const authority = await currentLiveOwnerAuthority(A);
    const bytes = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array([1])); c.enqueue(new Uint8Array([2])); },
    });
    let ended = 0;
    const reader = releaseOnEnd(bytes, () => ended++, undefined, () => liveMayPublish(authority!)).getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    rows.delete(A);
    await expect(reader.read()).rejects.toThrow('Atlas live owner authorization withdrawn');
    expect(ended).toBe(1);
  });

  test('all live entry points have a verified admission and private chunk/event fence', () => {
    const root = 'src/routes/api/';
    const read = readFileSync(root + 'live-stream/$hubId.ts', 'utf8');
    const session = readFileSync(root + 'live-stream/session.ts', 'utf8');
    const fallback = readFileSync(root + 'live.ts', 'utf8');
    const live = readFileSync('src/lib/live.server.ts', 'utf8');
    expect(read).toContain('currentLiveOwnerAuthority(userId)');
    expect(read).toContain('authorizedTouchHub(userId, params.hubId, authority)');
    expect(read).toContain('releaseOnEnd(res.body, done, ownerAbort.signal, authorizeChunk)');
    expect(read).toContain('const allowed = await liveMayPublish(authority)');
    expect(session).toContain('readyHubFor(cfg, userId, 3_000, authority)');
    expect(session).toContain('await liveMayPublish(authority)');
    expect(fallback).toContain('liveStream(userId, request.signal, authority)');
    expect(live).toContain('liveGrantMatches(authority, t)');
    expect(live).toContain('await liveMayPublish(authority)');
    expect(live).toContain('MAX_PENDING_LIVE_EVENTS = 64');
  });
});
