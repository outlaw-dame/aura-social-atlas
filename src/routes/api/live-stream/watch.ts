import { createFileRoute } from "@tanstack/react-router";

const HUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATUS = /^[A-Za-z0-9_-]{1,64}$/;
const SIG = /^[0-9]{1,6}\.[0-9]{1,6}\.[0-9a-z]{1,8}$/;
/** The tab's own id for its lease (a random UUID per open conversation). */
const SUB = HUB;

/**
 * A tab has a conversation open (or closed it): the person's live hub watches it and says on the stream when it
 * changes (src/lib/live-hub.server.ts watchConversation). Body: { hubId, statusId, on, sub, sig? }; `sub` is the tab's
 * own lease, so one tab leaving doesn't end the watch for another. Only the person's own
 * open hub; 404 when this server keeps no streams or the hub is gone (the tab reads the conversation itself as before).
 */
export const Route = createFileRoute("/api/live-stream/watch")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const headers = { "cache-control": "no-store" };
        const { durableConfig } = await import("@/lib/assistant/durable.server");
        if (!durableConfig()) return new Response("Not found", { status: 404, headers });
        const { userIdFromRequest } = await import("@/lib/intelligence/session.server");
        const userId = await userIdFromRequest(request);
        if (!userId) return new Response("Sign in to Atlas", { status: 401, headers });
        const text = await request.text().catch(() => "");
        if (text.length > 512) return new Response("Too large", { status: 413, headers });
        let body: { hubId?: unknown; statusId?: unknown; on?: unknown; sub?: unknown; sig?: unknown };
        try { body = JSON.parse(text) as typeof body; } catch { return new Response("Bad request", { status: 400, headers }); }
        const { hubId, statusId, on, sub, sig } = body ?? {};
        if (typeof hubId !== "string" || !HUB.test(hubId) || typeof statusId !== "string" || !STATUS.test(statusId) || typeof on !== "boolean"
          || typeof sub !== "string" || !SUB.test(sub)
          || (sig !== undefined && (typeof sig !== "string" || !SIG.test(sig)))) {
          return new Response("Bad request", { status: 400, headers });
        }
        const { watchConversation } = await import("@/lib/live-hub.server");
        const r = watchConversation(userId, hubId, statusId, on, sub, sig as string | undefined);
        if (!r.ok) return Response.json({ watching: false, reason: r.reason }, { status: r.reason === "no-hub" ? 404 : 429, headers });
        return Response.json({ watching: on }, { headers });
      },
    },
  },
});
