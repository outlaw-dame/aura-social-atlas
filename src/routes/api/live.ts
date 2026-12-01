import { createFileRoute } from "@tanstack/react-router";

/** Live updates from Fedizen for the signed-in person, as Server-Sent Events (src/lib/live.server.ts). */
export const Route = createFileRoute("/api/live")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { userIdFromRequest } = await import("@/lib/intelligence/session.server");
        const userId = await userIdFromRequest(request);
        if (!userId) return new Response("Sign in to Atlas", { status: 401 });
        // The direct SSE fallback must not bypass the distributed witness.
        // Missing or failed canonical authority never starts a provider socket.
        const { currentLiveOwnerAuthority } = await import("@/lib/live-owner-authority.server");
        const authority = await currentLiveOwnerAuthority(userId);
        if (!authority) return new Response("Live authorization unavailable", {
          status: 503, headers: { "cache-control": "no-store" },
        });
        const { liveStream } = await import("@/lib/live.server");
        return new Response(liveStream(userId, request.signal, authority), {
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
