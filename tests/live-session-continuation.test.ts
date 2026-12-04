import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { capturedLiveSessionContinuation } from '../src/lib/intelligence/session.server';
import {
  CONFIRMED_FOR_MS, forgetConfirmedSessions,
} from '../src/integrations/supabase/live-session.server';
import {
  boundedLiveSessionCheck, watchLiveSession,
} from '../src/lib/live-session-watch.server';
import { releaseOnEnd } from '../src/lib/live-hub.server';

const start = 1_800_000_000_000;
const claims = { sub: 'owner-a', session_id: 'session-a', exp: (start + 120_000) / 1000 };
type Answer = { data: { user: { id: string } | null }; error: unknown };
const yes = (id: string): Answer => ({ data: { user: { id } }, error: null });
const no: Answer = { data: { user: null }, error: { status: 403 } };

const authResults = (...answers: Answer[]) => {
  let calls = 0;
  const supabase = {
    auth: { async getUser() {
      const result = answers[Math.min(calls, answers.length - 1)];
      calls++;
      return result;
    } },
  };
  return { supabase, get calls() { return calls; } };
};
const until = async (condition: () => boolean, maxMs = 1_000) => {
  const stop = Date.now() + maxMs;
  while (Date.now() < stop) {
    if (condition()) return;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error('Live session test condition timed out');
};

beforeEach(() => forgetConfirmedSessions());
afterEach(() => forgetConfirmedSessions());

describe('ongoing Supabase session, independent of the Fedizen OAuth grant', () => {
  test('the captured JWT reuses a short verified cache and checks the SAME session after sign-out', async () => {
    let clock = start;
    const auth = authResults(yes('owner-a'), no);
    const mayContinue = capturedLiveSessionContinuation(auth.supabase, 'jwt-a', claims, () => clock);
    expect(await mayContinue()).toBe(true);
    for (let i = 0; i < 20; i++) {
      clock += 100;
      expect(await mayContinue()).toBe(true);
    }
    expect(auth.calls).toBe(1); // not one Auth call per event or HTTP chunk
    clock = start + CONFIRMED_FOR_MS + 1;
    expect(await mayContinue()).toBe(false); // signing out removes Auth session
    expect(auth.calls).toBe(2);
    expect(await mayContinue()).toBe(false); // this reader is permanently retired
    expect(auth.calls).toBe(2);
  });

  test('periodic check bypasses a warm lease and permanently withdraws the reader', async () => {
    let clock = start;
    const auth = authResults(yes('owner-a'), no, yes('owner-a'));
    const mayContinue = capturedLiveSessionContinuation(auth.supabase, 'jwt-a', claims, () => clock);
    expect(await mayContinue()).toBe(true);
    clock += 1;
    expect(await mayContinue()).toBe(true);
    expect(auth.calls).toBe(1);
    expect(await mayContinue(true)).toBe(false);
    expect(await mayContinue()).toBe(false);
    expect(auth.calls).toBe(2);
  });

  test('scheduled idle watcher requests a fresh check, not cached lease', async () => {
    let fresh: boolean | undefined;
    let withdrawn = 0;
    const stop = watchLiveSession(async (forceFresh) => { fresh = forceFresh; return false; }, () => withdrawn++, 5);
    try {
      await until(() => withdrawn === 1);
      expect(fresh).toBe(true);
    } finally { stop(); }
  });

  test('an expired captured JWT is refused even if the Auth endpoint still accepts the session', async () => {
    let clock = start;
    const auth = authResults(yes('owner-a'));
    const expiredAt = start + 1_000;
    const mayContinue = capturedLiveSessionContinuation(auth.supabase, 'jwt-a', {
      ...claims, exp: expiredAt / 1000,
    }, () => clock);
    expect(await mayContinue()).toBe(true);
    clock = expiredAt;
    expect(await mayContinue()).toBe(false);
    expect(auth.calls).toBe(1);
  });

  test('missing expiry, another owner, and Auth transport error all fail closed', async () => {
    const different = authResults(yes('owner-b'));
    const other = capturedLiveSessionContinuation(different.supabase, 'jwt-a', claims, () => start);
    expect(await other()).toBe(false);
    const missingExpiry = capturedLiveSessionContinuation(different.supabase, 'jwt-a',
      { sub: 'owner-a', session_id: 'session-a' }, () => start);
    expect(await missingExpiry()).toBe(false);
    const noSession = authResults(yes('owner-a'));
    const missingSessionId = capturedLiveSessionContinuation(noSession.supabase, 'jwt-a',
      { sub: 'owner-a', exp: claims.exp }, () => start);
    expect(await missingSessionId()).toBe(false);
    expect(noSession.calls).toBe(0); // never amplify Auth traffic per stream chunk
    const broken = { auth: { getUser: async () => { throw Error('Auth unavailable'); } } };
    const fail = capturedLiveSessionContinuation(broken, 'jwt-a', claims, () => start);
    expect(await fail()).toBe(false);
  });

  test('a stalled Auth check has a timeout; neither a hanging check nor throw can grant access', async () => {
    const never = () => new Promise<boolean>(() => undefined);
    expect(await boundedLiveSessionCheck(never, 10)).toBe(false);
    expect(await boundedLiveSessionCheck(async () => { throw Error('offline'); }, 10)).toBe(false);
    expect(await boundedLiveSessionCheck(async () => true, 10)).toBe(true);
  });

  test('an idle stream periodically rejects a revoked session without provider events', async () => {
    let valid = true, withdrawn = 0, checks = 0;
    const stop = watchLiveSession(async () => {
      checks++;
      return valid;
    }, () => withdrawn++, 5);
    try {
      await until(() => checks >= 2);
      expect(withdrawn).toBe(0);
      valid = false;
      await until(() => withdrawn === 1);
      const count = checks;
      await new Promise(r => setTimeout(r, 25));
      expect(withdrawn).toBe(1);
      expect(checks).toBe(count); // no timer leak after withdrawal
    } finally { stop(); }
  });

  test('a cancelled reader does not react to a late check result', async () => {
    let resolve!: (valid: boolean) => void;
    let checks = 0, withdrawn = 0;
    const stop = watchLiveSession(() => {
      checks++;
      return new Promise<boolean>(r => { resolve = r; });
    }, () => withdrawn++, 5);
    await until(() => checks === 1);
    await new Promise(r => setTimeout(r, 25)); // no overlapping polls
    expect(checks).toBe(1);
    stop(); stop();
    resolve(false);
    await new Promise(r => setTimeout(r, 15));
    expect(withdrawn).toBe(0);
    expect(checks).toBe(1);
  });

  test('each active session is revoked independently, never closing another owner\'s valid stream', async () => {
    let allowA = true, bChecks = 0, aEnded = 0, bEnded = 0;
    const stopA = watchLiveSession(async () => allowA, () => aEnded++, 5);
    const stopB = watchLiveSession(async () => { bChecks++; return true; }, () => bEnded++, 5);
    try {
      allowA = false;
      await until(() => aEnded === 1);
      await until(() => bChecks >= 2);
      expect(bEnded).toBe(0);
    } finally { stopA(); stopB(); }
  });

  test('buffered stream bytes are discarded on Supabase session withdrawal', async () => {
    let allowed = true, ended = 0;
    const backing = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        c.enqueue(new Uint8Array([2]));
      },
    });
    const reader = releaseOnEnd(backing, () => ended++, undefined,
      () => boundedLiveSessionCheck(async () => allowed)).getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    allowed = false;
    await expect(reader.read()).rejects.toThrow('Atlas live owner authorization withdrawn');
    expect(ended).toBe(1);
  });

  test('routes bind captured session to both direct SSE and retained hub readers', () => {
    const prefix = 'src/routes/api/';
    const fallback = readFileSync(prefix + 'live.ts', 'utf8');
    const reader = readFileSync(prefix + 'live-stream/$hubId.ts', 'utf8');
    const cursor = readFileSync(prefix + 'live-stream/session.ts', 'utf8');
    for (const code of [fallback, reader, cursor])
      expect(code).toContain('liveSessionFromRequest(request)');
    expect(fallback).toContain('watchLiveSession(session.mayContinue, onDisconnect)');
    expect(fallback).toContain('boundedLiveSessionCheck(session.mayContinue)');
    expect(reader).toContain('watchLiveSession(session.mayContinue, () => ownerAbort.abort())');
    expect(reader).toContain('authorizedTouchHub(userId, params.hubId, authority)');
    expect(fallback).toContain('if (request.signal.aborted) onDisconnect()');
    expect(reader).toContain('if (request.signal.aborted) onClientAbort()');
    expect(reader).toContain('if (ownerAbort.signal.aborted) {');
    expect(reader).toContain('ownerAbort.abort()');
    expect(reader).toContain('boundedLiveSessionCheck(session.mayContinue)');
    expect(cursor).toContain('boundedLiveSessionCheck(() => session.mayContinue(true))');
    expect(fallback).toContain('boundedLiveSessionCheck(() => session.mayContinue(true))');
    expect(reader).toContain('boundedLiveSessionCheck(() => session.mayContinue(true))');
  });
});
