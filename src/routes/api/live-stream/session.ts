import { createFileRoute } from "@tanstack/react-router";

/**
 * The signed-in person's live hub (src/lib/live-hub.server.ts): its id and where to read it. 404 when this server
 * keeps no streams, 503 when the stream server didn't answer; either way the browser uses /api/live.
 */
export const Route = createFileRoute("/api/live-stream/session")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { durableConfig } = await import("@/lib/assistant/durable.server");
        const cfg = durableConfig();
        if (!cfg) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
        const { liveSessionFromRequest } = await import("@/lib/intelligence/session.server");
        const session = await liveSessionFromRequest(request);
        if (!session) return new Response("Sign in to Atlas", { status: 401 });
        const { userId } = session;
        const { currentLiveOwnerAuthority, liveMayPublish } = await import("@/lib/live-owner-authority.server");
        const authority = await currentLiveOwnerAuthority(userId);
        if (!authority) return new Response("Live authorization unavailable", {
          status: 503, headers: { "cache-control": "no-store" },
        });
        const { readyHubFor, closeHubForOwner } = await import("@/lib/live-hub.server");
        const hub = await readyHubFor(cfg, userId, 3_000, authority);
        // A remote SQL withdrawal can commit while this worker awaits
        // Durable Stream creation: never return its private replay URL.
        if (hub && !(await liveMayPublish(authority))) {
          closeHubForOwner(userId);
          return new Response("Live authorization unavailable", {
            status: 503, headers: { "cache-control": "no-store" },
          });
        }
        // The stream server didn't answer: /api/live this time.
        if (!hub) return new Response("Live hub unavailable", { status: 503, headers: { "cache-control": "no-store" } });
        // Stream creation is async: a signed-out session cannot receive even
        // the cursor pointing to previously buffered private events.
        const { boundedLiveSessionCheck } = await import("@/lib/live-session-watch.server");
        if (!(await boundedLiveSessionCheck(() => session.mayContinue(true))))
          return new Response("Session has ended", { status: 401, headers: { "cache-control": "no-store" } });
        return Response.json(hub, { headers: { "cache-control": "private, no-store" } });
      },
    },
  },
});
