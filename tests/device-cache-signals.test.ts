import { describe, expect, test } from 'bun:test';
import { validCacheNotice } from '../src/lib/device-cache-signals';

describe('metadata-only cross-tab invalidation notice', () => {
  const now = 1_800_000_000_000;
  const notice = {
    v: 1 as const,
    uid: '123e4567-e89b-42d3-a456-426614174000',
    at: now,
    sender: 'tab-123456',
    serial: 1,
  };

  test('recognizes only same-version recent UUID-scoped clears', () => {
    expect(validCacheNotice(notice, now)).toBe(true);
    expect(validCacheNotice({ ...notice, uid: 'someone-else' }, now)).toBe(false);
    expect(validCacheNotice({ ...notice, v: 2 }, now)).toBe(false);
    expect(validCacheNotice({ ...notice, sender: '' }, now)).toBe(false);
    expect(validCacheNotice({ ...notice, sender: 'x'.repeat(81) }, now)).toBe(false);
    expect(validCacheNotice({ ...notice, serial: 0 }, now)).toBe(false);
    expect(validCacheNotice({ ...notice, serial: NaN }, now)).toBe(false);
    // Delayed sign-out notice must still invalidate a tab waking from suspension.
    expect(validCacheNotice({ ...notice, at: now - 24 * 60 * 60_000 }, now)).toBe(true);
    expect(validCacheNotice({ ...notice, at: now + 5_001 }, now)).toBe(false);
  });

  test('rejects malformed messages without throwing', () => {
    for (const bad of [null, undefined, 5, 'bad', [], {}, { ...notice, at: Infinity }]) {
      expect(validCacheNotice(bad, now)).toBe(false);
    }
  });
});
