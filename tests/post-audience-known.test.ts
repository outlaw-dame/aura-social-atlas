import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { restHomeByStatus } from '../src/lib/bonfire-private.server';
import { withoutStreamAudience } from '../src/lib/live.server';
import type { FedizenPost } from '../src/lib/fedizen-feed';

const card = (o: Partial<FedizenPost>): FedizenPost => ({ id: 'x', author: 'A', handle: '@a', url: 'https://fedizen.net/x', paragraphs: ['hi'], ...o } as FedizenPost);
const src = (f: string) => readFileSync(f, 'utf8');

describe('who may see a post: known, as Mastodon apps know it', () => {
  test('REST Home cards are matched by status id with their audience, never with REST’s booster', () => {
    const m = restHomeByStatus([
      card({ id: 'r1', statusId: 'S1', visibility: 'private', boostedBy: 'Someone', booster: { name: 'Someone', acct: 'someone' } as never }),
      card({ id: 'r2', statusId: 'S1', visibility: 'public' }),
      card({ id: 'r3', statusId: 'S2', visibility: 'unlisted' }),
      card({ id: 'r4' }),
    ]);
    expect([...m.keys()]).toEqual(['S1', 'S2']);
    expect(m.get('S1')?.visibility).toBe('private'); // the first (newest) card wins
    expect(m.get('S1')?.boostedBy).toBeUndefined();
    expect(m.get('S1')?.booster).toBeUndefined();
  });

  test('a streamed post loses the audience Bonfire’s stream claims (it calls every post public)', () => {
    const p = withoutStreamAudience(card({ statusId: 'S1', visibility: 'public' }));
    expect('visibility' in p).toBe(false);
    expect(p.statusId).toBe('S1');
  });

  test('native Home reads REST Home once for the newest page only', () => {
    const f = src('src/lib/bonfire-private.functions.ts');
    expect(f).toContain("if (first) {");
    expect(f).toContain("'/api/v1/timelines/home?limit=40', { freshProvider: true }");
    expect(f).toContain('hydratedHome(native, home, connection.accessToken, connection.accountHandle, !data.homeAfter)');
    // Bounded within the page's hydration allowance: never holds the first page past it.
    expect(f).toContain('const HYDRATION_MS = 2500;');
    expect(f).toContain('const HOME_PREFETCH_MS = 1500;');
    expect(f).toContain('const HYDRATION_MIN_MS = 1000;');
    expect(f).toContain('new Promise<null>(done => setTimeout(() => done(null), HOME_PREFETCH_MS))');
    expect(f).toContain('}, budgetMs, undefined, async missing => {');
    // The Device Lab answers the new phone-facing read.
    expect(src('device-lab/src/server/handlers.ts')).toContain('getFedizenPostAudience:');
    // Continuation pages keep reading post by post.
    expect(f.match(/hydratedHome\(native, home, connection\.accessToken, connection\.accountHandle\)/g)).toHaveLength(1);
  });

  test('Reply is never disabled for an unknown audience; Boost only for a known non-public one', () => {
    const bar = src('src/components/social/PostActionBar.tsx');
    expect(bar).not.toContain('disabled={!replyable}');
    expect(bar).toContain("const boostable = p.visibility !== 'private' && p.visibility !== 'direct';");
    expect(bar).toContain('onQuote={() => void reactions.quote(p)}');
  });

  test('the server reads the audience fresh before a boost, and refuses anything but public or quiet public', () => {
    const f = src('src/lib/fedizen.functions.ts');
    const at = f.indexOf('export const setFedizenReaction');
    const body = f.slice(at, f.indexOf('\n  });', at));
    const check = body.indexOf("if (data.kind === 'boost' && data.on)");
    expect(check).toBeGreaterThan(0);
    expect(body.indexOf('readAudience(c.token, data.statusId)')).toBeGreaterThan(check);
    expect(body).toContain("if (seen.visibility !== 'public' && seen.visibility !== 'unlisted') return { ok: false, error: 'not-boostable' };");
    expect(body.indexOf("'not-boostable'")).toBeLessThan(body.indexOf("c.send('POST'"));
    const read = f.slice(f.indexOf('async function readAudience'), f.indexOf('export const getFedizenPostAudience'));
    expect(read).toContain('freshProvider: true, foreground: true');
  });

  test('a reply to a card without its audience opens at once and asks Fedizen; Post waits for the answer', () => {
    const p = src('src/components/social/usePublish.ts');
    expect(p).toContain('const ready = canPost && !sending && !checkingAudience');
    expect(p).toContain("setAudienceRaw('direct');\n    void checkAudience(p);");
    expect(p).toContain('if (replyTo && !canReplyToPost(replyTo)) { void checkAudience(replyTo); return null; }');
    expect(p).toContain(': 0) : 3;'); // only the narrowest audience while unknown
  });
});
