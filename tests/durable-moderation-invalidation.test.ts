import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { QueryClient } from '@tanstack/react-query';
import { onModerationInvalidated } from '../src/lib/moderation-change.server';
import { forgetModeration } from '../src/lib/moderation-cache.server';
import { revokeOriginReplies } from '../src/components/social/originRepliesCache';

describe('moderation invalidation', () => {
  test('owner hint contains no permissions or credentials; unsubscribe stops delivery', () => {
    const events: string[] = [];
    const stop = onModerationInvalidated(owner => events.push(owner));
    try { forgetModeration('owner-a'); expect(events).toEqual(['owner-a']); }
    finally { stop(); }
    forgetModeration('owner-b');
    expect(events).toEqual(['owner-a']);
  });
  test('discovery reset starts while an unrelated conversation refresh is still pending', async () => {
    const calls: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const qc = {
      cancelQueries: async ({ queryKey }: { queryKey: string[] }) => { calls.push('cancel:' + queryKey.join(':')); },
      setQueryData: (queryKey: readonly string[]) => { calls.push('revoke:' + queryKey.join(':')); },
      setQueriesData: ({queryKey}: {queryKey: readonly string[]}) => { calls.push('revoke-ingestion:' + queryKey[1]); },
      invalidateQueries: async ({ queryKey }: { queryKey: string[] }) => { calls.push('refresh:' + queryKey.join(':')); },
      resetQueries: async ({ queryKey }: { queryKey: string[] }) => {
        calls.push('reset:' + queryKey.join(':'));
        if (queryKey[0] === 'origin-replies') await hold;
      },
    } as unknown as QueryClient;
    const task = revokeOriginReplies(qc, 'owner-a');
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toContain('reset:fedizen-hidden-accounts:owner-a');
      expect(calls).toContain('revoke:spotlight-viewer:owner-a');
      expect(calls).toContain('refresh:spotlight-viewer:owner-a');
      expect(calls).toContain('revoke-ingestion:owner-a');
      expect(calls.every(c => c.endsWith(':owner-a'))).toBe(true);
    } finally { release(); await task; }
  });
  test('reuse the authorized durable hub and reset on gaps, without adding an allow payload', () => {
    const hub = readFileSync('src/lib/live-hub.server.ts', 'utf8');
    expect(hub).toContain("append(h, { type: 'moderation' })");
    expect(hub).toContain('hubs.get(ownerId) === h');
    const client = readFileSync('src/components/social/LiveUpdates.tsx', 'utf8');
    expect(client).toContain("event === 'moderation'");
    expect(client).toContain('if (!connectionCurrent(signal)) return;');
    const fence=readFileSync('src/components/social/live-connection-fence.ts','utf8');
    expect(fence).toContain('!stopped&&!signal.aborted&&controller?.signal===signal&&sessionCurrent');
    expect(client).toContain('revokeOriginReplies(qc, user.id)');
  });
});
