import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { CHECK_MS, nextReadIn } from '../src/lib/thread-live';

describe('an open conversation that did not load whole', () => {
  test('is read again after 4 s, then 12 s, then at the usual pace', () => {
    expect(nextReadIn(0)).toBe(CHECK_MS);
    expect(nextReadIn(1)).toBe(4_000);
    expect(nextReadIn(2)).toBe(12_000);
    expect(nextReadIn(3)).toBe(CHECK_MS);
    expect(nextReadIn(9)).toBe(CHECK_MS);
  });

  test('a post that is gone is not retried quickly; a timeout says Fedizen is slow', () => {
    const hook = readFileSync('src/components/social/useThread.ts', 'utf8');
    expect(hook).toMatch(/r\.error && r\.error !== 'not-found' \? failures\.current \+ 1 : 0/);
    // Only Fedizen's own timeout reads as slow, never a failure reaching Atlas's server.
    expect(hook).toMatch(/slow: !q\.isError && !!q\.data\?\.slow/);
    const server = readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    expect(server).toMatch(/r\.failure === 'unreachable'/);
    expect(server).toMatch(/slow\(ctx\) \? \{ slow: true as const \}/);
  });
});

describe('conversations load, even when Fedizen or Atlas\'s share of its minute is short', () => {
  test('a refusal says when there will be room, and the page waits that long instead of asking into it', () => {
    expect(nextReadIn(1, 9_000)).toBe(9_000);
    expect(nextReadIn(2, 500)).toBe(2_000);       // never sooner than 2 s
    expect(nextReadIn(1, 120_000)).toBe(CHECK_MS); // never later than the usual check
    expect(nextReadIn(0, 9_000)).toBe(CHECK_MS);   // a read that worked goes back to the usual pace
  });

  test('opening (and trying again) is what the reader waits on; checking an open one is ordinary', () => {
    const hook = readFileSync('src/components/social/useThread.ts', 'utf8');
    expect(hook).toContain("...(opened.current ? { refresh: true } : {})");
    expect(hook).toContain('refetch: () => { opened.current = false; void q.refetch(); }');
    const server = readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    expect(server).toContain("const opts = data.refresh ? {} : { foreground: true };");
    const transport = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    expect(transport).toContain("strictModeration || opts.foreground ? 'priority'");
  });
});
