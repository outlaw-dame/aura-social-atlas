import { createFileRoute } from "@tanstack/react-router";

/** Live updates from Fedizen for the signed-in person, as Server-Sent Events (src/lib/live.server.ts). */
export const Route = createFileRoute("/api/live")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { liveSessionFromRequest } = await import("@/lib/intelligence/session.server");
        const session = await liveSessionFromRequest(request);
        if (!session) return new Response("Sign in to Atlas", { status: 401 });
        const { userId } = session;
        // The direct SSE fallback must not bypass the distributed witness.
        // Missing or failed canonical authority never starts a provider socket.
        const { currentLiveOwnerAuthority } = await import("@/lib/live-owner-authority.server");
        const authority = await currentLiveOwnerAuthority(userId);
        if (!authority) return new Response("Live authorization unavailable", {
          status: 503, headers: { "cache-control": "no-store" },
        });
        const { boundedLiveSessionCheck, watchLiveSession } = await import("@/lib/live-session-watch.server");
        if (!(await boundedLiveSessionCheck(() => session.mayContinue(true))))
          return new Response("Session has ended", { status: 401, headers: { "cache-control": "no-store" } });
        const { liveStream } = await import("@/lib/live.server");
        const { releaseOnEnd } = await import("@/lib/live-hub.server");
        const abort = new AbortController();
        const onDisconnect = () => abort.abort();
        request.signal.addEventListener("abort", onDisconnect, { once: true });
        if (request.signal.aborted) onDisconnect(); // aborted before listener registration
        const stopWatching = watchLiveSession(session.mayContinue, onDisconnect);
        const done = () => {
          stopWatching();
          request.signal.removeEventListener("abort", onDisconnect);
          abort.abort();
        };
        const upstream = liveStream(userId, abort.signal, authority);
        // Upstream events are canonical-grant-checked when verified; this
        // additional per-client check refuses old JWTs after Atlas logout.
        // Reuse the continuation-only lease between fresh scheduled checks, not one Auth call per
        // frame or heartbeat.
        const body = releaseOnEnd(
          upstream, done, abort.signal,
          () => boundedLiveSessionCheck(session.mayContinue),
        );
        return new Response(body, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store, no-transform",
            "x-accel-buffering": "no",
          },
        });
      },
    },
  },
});
