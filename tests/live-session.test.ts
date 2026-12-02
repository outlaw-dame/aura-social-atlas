import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  MAX_SESSION_CHECKS,
  confirmStreamSession,
  boundedAuthFetchSignal,
  confirmLiveSession,
  forgetConfirmedSessions,
} from "../src/integrations/supabase/live-session.server";

type Answer = { data: { user: { id: string } | null }; error: unknown } | Error;

function authAnswering(...answers: Answer[]) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    auth: {
      async getUser() {
        const next = answers[Math.min(calls, answers.length - 1)];
        calls += 1;
        if (next instanceof Error) throw next;
        return next;
      },
    },
  };
}

const live = (id: string): Answer => ({ data: { user: { id } }, error: null });
const ended: Answer = { data: { user: null }, error: { status: 403, code: "session_not_found" } };
const now = 1_800_000_000_000;
const claims = { sub: "user-a", session_id: "session-1", exp: now / 1000 + 3600 };

describe("signed-out sessions are refused on private routes", () => {
  beforeEach(() => forgetConfirmedSessions());

  test("a live session passes", async () => {
    expect(await confirmLiveSession(authAnswering(live("user-a")), "jwt", claims, now)).toBe(true);
  });

  test("a session Supabase Auth no longer knows is refused", async () => {
    expect(await confirmLiveSession(authAnswering(ended), "jwt", claims, now)).toBe(false);
  });

  test("an Auth outage refuses rather than trusting the signature alone", async () => {
    expect(
      await confirmLiveSession(authAnswering(new Error("fetch failed")), "jwt", claims, now),
    ).toBe(false);
  });

  test("a token whose user differs from the session user is refused", async () => {
    expect(await confirmLiveSession(authAnswering(live("user-b")), "jwt", claims, now)).toBe(false);
  });

  test("missing subject is refused without asking Auth", async () => {
    const auth = authAnswering(live("user-a"));
    expect(await confirmLiveSession(auth, "jwt", { session_id: "session-1" }, now)).toBe(false);
    expect(auth.calls).toBe(0);
  });

  test("a completed positive check cannot admit a new request after sign-out", async () => {
    const auth = authAnswering(live("user-a"), ended);
    expect(await confirmLiveSession(auth, "jwt", claims, now)).toBe(true);
    expect(await confirmLiveSession(auth, "jwt", claims, now + 1)).toBe(false);
    expect(auth.calls).toBe(2);
  });

  test("a warm stream lease never admits a new request, and observed denial retires it", async () => {
    const auth = authAnswering(live("user-a"), ended);
    expect(await confirmStreamSession(auth, "jwt", claims, now)).toBe(true);
    expect(await confirmStreamSession(auth, "jwt", claims, now + 1)).toBe(true);
    expect(auth.calls).toBe(1);
    expect(await confirmLiveSession(auth, "jwt", claims, now + 2)).toBe(false);
    expect(await confirmStreamSession(auth, "jwt", claims, now + 3)).toBe(false);
    expect(auth.calls).toBe(3);
  });

  test("different JWTs sharing a session do not inherit another token's in-flight approval", async () => {
    const auth = authAnswering(live("user-a"), ended);
    expect(await Promise.all([
      confirmLiveSession(auth, "jwt-a", claims, now),
      confirmLiveSession(auth, "jwt-b", claims, now),
    ])).toEqual([true,false]);
    expect(auth.calls).toBe(2);
  });

  test("bounded distinct-flight overload denies without evicting pending authorization", async () => {
    let calls=0, resolve!: (a:Answer)=>void;
    const held=new Promise<Answer>(r=>{resolve=r;});
    const auth={auth:{getUser:async()=>{calls++;return held as Promise<Exclude<Answer,Error>>;}}};
    const requests=Array.from({length:MAX_SESSION_CHECKS},(_,i)=>confirmLiveSession(auth,"jwt-"+i,claims,now));
    try {
      expect(await confirmLiveSession(auth,"overflow",claims,now)).toBe(false);
      expect(calls).toBe(MAX_SESSION_CHECKS);
    } finally {resolve(live("user-a"));}
    expect((await Promise.all(requests)).every(Boolean)).toBe(true);
  });

  test("a timed-out Auth check cannot be replaced repeatedly or warm a positive lease", async () => {
    let calls=0, release!: (a:Exclude<Answer,Error>)=>void;
    const pending=new Promise<Exclude<Answer,Error>>(r=>{release=r;});
    const auth={auth:{getUser:async()=>{
      calls++;
      return calls===1 ? pending : ended as Exclude<Answer,Error>;
    }}};
    try {
      expect(await confirmStreamSession(auth,"hung-token",claims,now)).toBe(false);
      expect(await confirmLiveSession(auth,"hung-token",claims,now+1)).toBe(false);
      expect(calls).toBe(1);
    } finally {release(live("user-a") as Exclude<Answer,Error>);}
    // Let the original SDK call settle and release its exact flight slot.
    await new Promise(r=>setTimeout(r,0));
    expect(await confirmStreamSession(auth,"hung-token",claims,now+2)).toBe(false);
    expect(calls).toBe(2);
  }, 8_000);

  test("Auth network deadline preserves caller abort and excludes database requests", () => {
    const controller=new AbortController();
    const authSignal=boundedAuthFetchSignal("https://example.supabase.co/auth/v1/user",{signal:controller.signal});
    const dbSignal=boundedAuthFetchSignal("https://example.supabase.co/rest/v1/items",{signal:controller.signal});
    expect(dbSignal).toBe(controller.signal);
    expect(authSignal).not.toBe(controller.signal);
    controller.abort();
    expect(authSignal?.aborted).toBe(true);
  });

  test("a page's simultaneous reads share one Auth round trip", async () => {
    const auth = authAnswering(live("user-a"));
    const results = await Promise.all(
      Array.from({ length: 12 }, () => confirmLiveSession(auth, "jwt", claims, now)),
    );
    expect(results.every(Boolean)).toBe(true);
    expect(auth.calls).toBe(1);
  });

  test("simultaneous reads of a signed-out session are all refused", async () => {
    const auth = authAnswering(ended);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => confirmLiveSession(auth, "jwt", claims, now)),
    );
    expect(results.some(Boolean)).toBe(false);
    expect(auth.calls).toBe(1);
  });

  test("a refusal is never remembered", async () => {
    const auth = authAnswering(ended, live("user-a"));
    expect(await confirmLiveSession(auth, "jwt", claims, now)).toBe(false);
    expect(await confirmLiveSession(auth, "jwt", claims, now + 1)).toBe(true);
    expect(auth.calls).toBe(2);
  });

  test("expired tokens are denied without contacting Auth", async () => {
    const auth = authAnswering(live("user-a"), ended);
    const shortLived = { ...claims, exp: (now + 2_000) / 1000 };
    expect(await confirmLiveSession(auth, "jwt", shortLived, now)).toBe(true);
    expect(await confirmLiveSession(auth, "jwt", shortLived, now + 2_001)).toBe(false);
    expect(auth.calls).toBe(1);
  });

  test("tokens without a session id or expiration fail closed", async () => {
    const auth = authAnswering(live("user-a"));
    const noSession = { sub: "user-a", exp: claims.exp };
    expect(await confirmLiveSession(auth, "jwt", noSession, now)).toBe(false);
    expect(await confirmLiveSession(auth, "jwt", {sub:"user-a",session_id:"session-1"}, now)).toBe(false);
    expect(auth.calls).toBe(0);
  });

  test("both server entry points keep the live-session check (auth-middleware.ts is generated and may be rewritten)", () => {
    for (const file of [
      "src/integrations/supabase/auth-middleware.ts",
      "src/lib/intelligence/session.server.ts",
    ]) {
      const source = readFileSync(file, "utf8");
      expect(source).toContain("getClaims(token)");
      expect(source).toContain("confirmLiveSession(supabase, token, data.claims)");
    }
  });
});
