import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  clearHomeSnapshot, readHomeSnapshot, snapshotOf, SNAPSHOT_MAX_AGE, SNAPSHOT_MAX_POSTS, verifyView, writeHomeSnapshot,
} from '../src/lib/home-snapshot';
import { clearHomeCache } from '../src/lib/home-timeline';
import type { FedizenPost } from '../src/lib/fedizen-feed';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k),
};
const post = (id: string, o: Partial<FedizenPost> = {}): FedizenPost => ({ id, statusId: id, author: 'A', handle: '@a@fedizen.net', url: `https://fedizen.net/${id}`, paragraphs: [id], visibility: 'public', ...o });
const ids = (ps: readonly FedizenPost[]) => ps.map(p => p.id);

describe('Home kept on this device', () => {
  beforeEach(() => store.clear());

  test('kept per Atlas user, with the Fedizen account and audience Fedizen sent', () => {
    writeHomeSnapshot(snapshotOf('u1', 'me@fedizen.net', 'rest', [post('3', { visibility: 'private' }), post('2'), post('1')], undefined, 1000));
    const s = readHomeSnapshot('u1', 2000)!;
    expect(s.account).toBe('me@fedizen.net');
    expect(s.posts[0]!.visibility).toBe('private');
    expect(readHomeSnapshot('u2', 2000)).toBeNull();
    expect(readHomeSnapshot('u1', 1000 + SNAPSHOT_MAX_AGE + 1)).toBeNull();
    expect(readHomeSnapshot('u1', 999)).toBeNull(); // saved "in the future": not trusted
  });

  test('bounded: newest posts only, placeholders and not-on-Fedizen replies left out', () => {
    const many = Array.from({ length: 100 }, (_, i) => post(String(100 - i)));
    const s = snapshotOf('u1', 'me', 'rest', [post('t', { tombstone: true }), post('o', { notOnFedizen: { host: 'x' } }), ...many])!;
    expect(s.posts).toHaveLength(SNAPSHOT_MAX_POSTS);
    expect(s.posts[0]!.id).toBe('100');
    const huge = Array.from({ length: 60 }, (_, i) => post(String(i), { paragraphs: ['x'.repeat(40_000)] }));
    expect(JSON.stringify(snapshotOf('u1', 'me', 'rest', huge)).length).toBeLessThanOrEqual(1_000_000);
  });

  test('forgotten with Home on disconnect, sign-out and account switch', () => {
    writeHomeSnapshot(snapshotOf('u1', 'me', 'rest', [post('1')]));
    clearHomeCache('u1');
    expect(readHomeSnapshot('u1')).toBeNull();
    writeHomeSnapshot(snapshotOf('u1', 'me', 'rest', [post('1')]));
    clearHomeSnapshot('u1');
    expect(store.size).toBe(0);
  });

  test('a corrupt or older-shaped copy is ignored', () => {
    store.set('atlas-home-snapshot:u1', '{not json');
    expect(readHomeSnapshot('u1')).toBeNull();
    store.set('atlas-home-snapshot:u1', JSON.stringify({ v: 1, uid: 'u1', account: 'me', source: 'rest', savedAt: 1, posts: [post('1')] }));
    expect(readHomeSnapshot('u1', 2)).toBeNull();
  });
});

describe('verifyView: the kept list checked against Fedizen without moving what is read', () => {
  const kept = ['9', '8', '7', '6', '5', '4'].map(id => post(id));

  test('before Fedizen answers, the kept list shows as it was', () => {
    const v = verifyView(kept, [], { complete: false });
    expect(ids(v.posts)).toEqual(['9', '8', '7', '6', '5', '4']);
    expect(v.unchecked).toBe(6);
  });

  test('newer posts wait; edits replace in place; a post missing inside the answered stretch is gone', () => {
    const fresh = [post('11'), post('10'), post('9', { paragraphs: ['edited'] }), post('7'), post('6')];
    const v = verifyView(kept, fresh, { complete: false });
    expect(ids(v.held)).toEqual(['11', '10']);
    expect(ids(v.posts)).toEqual(['9', '7', '6', '5', '4']); // 8: deleted, blocked or no longer visible
    expect(v.posts[0]!.paragraphs).toEqual(['edited']);
    expect(v.unchecked).toBe(2); // 5 and 4 not answered for yet
    expect(v.gap).toBe(false);
  });

  test('the next page answers for the rest', () => {
    const fresh = [post('9'), post('8'), post('7'), post('6'), post('5'), post('3')];
    const v = verifyView(kept, fresh, { complete: false });
    expect(ids(v.posts)).toEqual(['9', '8', '7', '6', '5', '3']); // 4 gone; 3 placed after 5, where Fedizen has it
    expect(v.unchecked).toBe(0);
  });

  test('a post Fedizen has between kept ones is placed where Fedizen has it', () => {
    const v = verifyView(kept, [post('9'), post('8b'), post('8'), post('7')], { complete: false });
    expect(ids(v.posts)).toEqual(['9', '8b', '8', '7', '6', '5', '4']);
  });

  test('no overlap: Fedizen’s newest page waits behind the pill, with a gap; at the end of Home, the copy is gone', () => {
    const v = verifyView(kept, [post('30'), post('29')], { complete: false });
    expect(ids(v.posts)).toEqual(ids(kept));
    expect(ids(v.held)).toEqual(['30', '29']);
    expect(v.gap).toBe(true);
    const end = verifyView(kept, [post('30')], { complete: true });
    expect(end.posts).toEqual([]);
  });

  test('Home with no older page: every kept post is answered for', () => {
    const v = verifyView(kept, [post('9'), post('7')], { complete: true });
    expect(ids(v.posts)).toEqual(['9', '7']);
    expect(v.unchecked).toBe(0);
  });
});

describe('wiring', () => {
  const src = (f: string) => readFileSync(f, 'utf8');
  test('Home opens on the kept copy and is kept as shown, on desktop and phone', () => {
    const h = src('src/components/social/useFedizen.ts');
    expect(h).toContain('setRestored(id ? readHomeSnapshot(id) : null)');
    expect(h).toContain('data: safeHome ?? restoredHome');
    expect(h).not.toContain('clearHomeCache(id); clearKeptFeeds(id);\n  }, [id]);');
    expect(src('src/components/social/FedizenFeed.tsx')).toContain('useKeepHome(f.userId, f.data,');
    expect(src('src/components/f7/FedizenMobile.tsx')).toContain("useKeepHome(f.userId, f.data, 'rest', tl.posts, live);");
    expect(src('src/components/social/useKeepHome.ts')).toContain('!home.restored');
  });
});
