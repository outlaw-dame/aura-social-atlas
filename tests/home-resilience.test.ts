import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { clearPosition, findStep, POSITION_MAX_AGE, readPosition, whereToOpen, writePosition } from '../src/lib/reading-position';
import { appendOlder, savedNote } from '../src/lib/home-timeline';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage ??= {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k),
};
afterEach(() => { store.clear(); });

describe('older page deduplication', () => {
  test('removes duplicates within the new page and against previously shown posts', () => {
    const list = [{ id: 'a' }, { id: 'b' }];
    const result = appendOlder(list, [{ id: 'b' }, { id: 'c' }, { id: 'c' }, { id: 'd' }]);
    expect(result.map(p => p.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(list.map(p => p.id)).toEqual(['a', 'b']);
  });
});

describe('where the reader left Home', () => {
  test('kept per person and feed, for six hours', () => {
    writePosition('u1', 'home', { id: 'p5', offset: -40, date: '2026-11-28T10:00:00Z' }, 1_000);
    expect(readPosition('u1', 'home', 2_000)).toMatchObject({ id: 'p5', offset: -40, date: '2026-11-28T10:00:00Z' });
    expect(readPosition('u2', 'home', 2_000)).toBeNull();
    expect(readPosition('u1', 'home', 1_000 + POSITION_MAX_AGE + 1)).toBeNull();
    clearPosition('u1', 'home');
    expect(readPosition('u1', 'home', 2_000)).toBeNull();
  });
  test("opens on this device's place, or Fedizen's marker when it was saved later (another device)", () => {
    const now = 10_000_000;
    const local = { v: 1 as const, id: 'a', offset: 20, at: now - 60_000 };
    expect(whereToOpen(local, null, now)).toEqual({ id: 'a', offset: 20 });
    expect(whereToOpen(local, { id: 'b', at: now - 120_000 }, now)).toEqual({ id: 'a', offset: 20 });
    expect(whereToOpen(local, { id: 'b', at: now - 1_000 }, now)).toEqual({ id: 'b', offset: 0 });
    expect(whereToOpen(null, { id: 'b', at: now - POSITION_MAX_AGE - 1 }, now)).toBeNull();
    expect(whereToOpen(null, { id: null, at: null }, now)).toBeNull();
  });
  test('finds the post: scroll to it, load older pages (four at most), or stop; never by date (boosts break date order)', () => {
    expect(findStep(['a', 'b'], { id: 'b' }, true, 0)).toBe('scroll');
    expect(findStep(['a', 'b'], { id: 'z' }, true, 0)).toBe('load');
    expect(findStep(['a'], { id: 'z' }, true, 4)).toBe('stop');
    expect(findStep(['a'], { id: 'z' }, false, 0)).toBe('stop');
  });
  test('a page asked for counts once it arrives; movement only counts in Home, on screen', () => {
    const src = readFileSync('src/components/social/useReadingPosition.ts', 'utf8');
    expect(src).toContain('if (askedAt.current !== null && ps.length <= askedAt.current) {');
    expect(src).toContain('if (!root || !root.getClientRects().length) return;');
    expect(src).toContain('else if (box && !(e.target instanceof Node && box.contains(e.target))) return;');
  });
  test('Home cards carry their post id, and both Homes keep and restore the place', () => {
    expect(readFileSync('src/components/social/FedizenFeed.tsx', 'utf8')).toContain('data-post-id={p.id}><FeedPostCard');
    expect(readFileSync('src/components/f7/FedizenMobile.tsx', 'utf8')).toContain('data-post-id={p.id}><MobilePostCard');
    for (const f of ['src/components/social/FedizenFeed.tsx', 'src/components/f7/FedizenMobile.tsx']) expect(readFileSync(f, 'utf8')).toContain("useReadingPosition(f.userId, 'home', tl.posts, list,");
  });
  test("Fedizen's Home marker: read and written only as a position, nothing else in the body", () => {
    const src = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    expect(src).toContain('markers\\?timeline%5B%5D=home$');
    expect(src).toContain("z.object({ home: z.object({ last_read_id: z.string().regex(new RegExp(`^${ID}$`)) }).strict() }).strict()");
  });
});

describe('Home on provider failure or externally changed moderation', () => {
  test('server never replays an old per-user Home when the provider cannot answer', () => {
    const server = readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    const start = server.indexOf('export const getFedizenHome = ');
    const end = server.indexOf('export const getGroupedNotifications = ', start);
    const route = server.slice(start, end);
    expect(route).toContain("fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20', { freshProvider: true })");
    expect(route).toContain('const error = fedizenReadError(home.status, notes.status)');
    expect(route).toContain('posts,');
    expect(route).toContain('error,');
    expect(route).not.toContain('keepHome(');
    expect(route).not.toContain('keptHome(');
    expect(route).not.toContain('savedAt: kept.at');
    expect(server).not.toContain("import('./home-keep.server')");
  });

  test('client never turns an unavailable Home response back into old visible posts', () => {
    const client = readFileSync('src/components/social/useFedizen.ts', 'utf8');
    expect(client).toContain('const answer = await home({ data: { expectedAtlasUserId: id } })');
    expect(client).toContain('fullHomeRead.current = answer');
    expect(client).not.toContain('savedHome(');
    expect(client).toContain('staleTime: 30_000');
    expect(client).toContain('refetchOnWindowFocus: false');
    const algorithm = readFileSync('src/lib/home-timeline.ts', 'utf8');
    expect(algorithm).not.toContain('export function savedHome');
  });

  test('old saved-state UI remains a non-authoritative explanatory message only', () => {
    expect(savedNote(0, 4 * 60_000)).toBe('Fedizen isn’t answering right now. This is your timeline as of 4 minutes ago; new posts will appear when it’s back.');
    const timeline = readFileSync('src/components/social/useHomeTimeline.ts', 'utf8');
    expect(timeline).toContain('livePageOverlaps(current, r.posts)');
    const client = readFileSync('src/components/social/useFedizen.ts', 'utf8');
    expect(client).toContain('q.data.error || q.data.savedAt');
  });
});
