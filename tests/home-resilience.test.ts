import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { clearPosition, findStep, POSITION_MAX_AGE, readPosition, whereToOpen, writePosition } from '../src/lib/reading-position';
import { appendOlder, savedHome, savedNote } from '../src/lib/home-timeline';
import { _clearKeptHomes, forgetHome, KEEP_MS, keepHome, keptHome } from '../src/lib/home-keep.server';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage ??= {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k),
};
afterEach(() => { store.clear(); _clearKeptHomes(); });
const post = (id: string) => ({ id, author: 'A', handle: '@a', paragraphs: [id] }) as never;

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

describe('Home when Fedizen does not answer', () => {
  test("Atlas's server keeps each person's last good Home for 30 minutes, never across people", () => {
    keepHome('u1', { posts: [post('a')], notices: [], next: 'n' }, 1_000);
    expect(keptHome('u1', 2_000)).toMatchObject({ at: 1_000, next: 'n' });
    expect(keptHome('u2', 2_000)).toBeNull();
    expect(keptHome('u1', 1_000 + KEEP_MS + 1)).toBeNull();
    keepHome('u1', { posts: [], notices: [] }, 3_000);
    expect(keptHome('u1', 3_000)).toBeNull();
    keepHome('u1', { posts: [post('a')], notices: [] });
    forgetHome('u1');
    expect(keptHome('u1')).toBeNull();
  });
  test('server refuses stale process-kept bodies on a failed or denied provider read (#344)', () => {
    const src = readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    const body = src.slice(src.indexOf('export const getFedizenHome ='), src.indexOf('/**\n * Activity, grouped', src.indexOf('export const getFedizenHome =')));
    expect(body).toContain("fedizenGet(t.access_token, '/api/v1/timelines/home?limit=20', { freshProvider: true })");
    expect(body).toContain('if (home.status !== 200 || notes.status === 401 || notes.status === 403)');
    expect(body).toContain('posts: [], notices: [], error: error');
    expect(body).not.toContain('keptHome(context.userId)');
    expect(body).not.toContain('keepHome(context.userId');
    expect(src).toContain("(await import('./home-keep.server')).forgetHome(context.userId);");
    const older = src.slice(src.indexOf('export const getFedizenHomePage'), src.indexOf('export const getFedizenHomeLatest'));
    expect(older).toContain('{ freshProvider: true }');
  });
  test('the browser keeps the Home already shown, marked; never covers an expired connection', () => {
    const shown = { posts: [post('a')], notices: [] } as { posts: unknown[]; notices: unknown[]; error?: string; savedAt?: number };
    expect(savedHome({ posts: [], notices: [], error: 'unavailable' }, shown, 5_000)).toEqual({ posts: shown.posts, notices: [], savedAt: 5_000 });
    expect(savedHome({ posts: [], notices: [], error: 'expired' }, shown, 5_000).error).toBe('expired');
    expect(savedHome({ posts: [post('b')], notices: [] }, shown, 5_000).posts).toHaveLength(1);
    expect(savedHome({ posts: [], notices: [], error: 'unavailable' }, undefined, 5_000).error).toBe('unavailable');
    expect(savedHome({ posts: [], notices: [], error: 'unavailable' }, { ...shown, savedAt: 1_000 }, 5_000).savedAt).toBe(1_000);
  });
  test('says how old it is, and goes when Fedizen answers again', () => {
    expect(savedNote(0, 4 * 60_000)).toBe('Fedizen isn’t answering right now. This is your timeline as of 4 minutes ago; new posts will appear when it’s back.');
    expect(savedNote(0, 20_000)).toContain('as of just now');
    expect(readFileSync('src/components/social/useHomeTimeline.ts', 'utf8')).toContain('d?.savedAt ? { ...d, savedAt: undefined } : d');
    const hook = readFileSync('src/components/social/useFedizen.ts', 'utf8');
    expect(hook).not.toContain('initialData: cached.data');
    expect(hook).not.toContain('savedHome(r,');
    expect(hook).not.toContain('writeHomeCache(id,');
    expect(hook).toContain('clearHomeCache(id); clearKeptFeeds(id);');
  });
});
