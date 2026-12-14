import {liveOffRetryable,nextLiveRetryDelay,currentLiveConnection} from '../src/components/social/live-connection-fence';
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

test('temporary off signals recover with bounded backoff, definitive or unknown outcomes stop',()=>{
 expect(liveOffRetryable('unavailable')).toBe(true);expect(liveOffRetryable('authorization-unverified')).toBe(true);
 for(const reason of ['expired','not-connected','unknown',undefined,null,{}])expect(liveOffRetryable(reason)).toBe(false);
 let wait=2000;const schedule=[];for(let i=0;i<8;i++){schedule.push(wait);wait=nextLiveRetryDelay(wait);}
 expect(schedule).toEqual([2000,4000,8000,16000,32000,60000,60000,60000]);
 const old=new AbortController(),replacement=new AbortController();old.abort();
 expect(currentLiveConnection(old.signal,replacement,false,true)).toBe(false);
 expect(currentLiveConnection(replacement.signal,replacement,false,true)).toBe(true);
 const client=readFileSync('src/components/social/LiveUpdates.tsx','utf8');
 expect(client).toContain('off=!liveOffRetryable(d.reason)');
 expect(client).toContain('ctrl?.abort();ctrl=null;');
 expect(client).toContain('retireDiscoveryJournal(qc,user.id)');
 expect(client).toContain("window.addEventListener('pageshow',restored)");
 expect(client).toContain("window.removeEventListener('pageshow',restored)");
 expect(client).not.toContain('wait = 2000;\n      res.subscribeJson');
});
