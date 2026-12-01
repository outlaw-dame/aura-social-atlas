import { createFileRoute } from "@tanstack/react-router";

/**
 * Reading the person's live hub (Durable Streams read protocol: offset, live=sse|long-poll, cursor), only their own and
 * only while it's open; anything else is 404, and the browser asks /api/live-stream/session for a new one.
 */
export const Route = createFileRoute("/api/live-stream/$hubId")({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const { durableConfig, proxyStream } = await import("@/lib/assistant/durable.server");
        const cfg = durableConfig();
        if (!cfg) return new Response("Not found", { status: 404 });
        const { userIdFromRequest } = await import("@/lib/intelligence/session.server");
        const userId = await userIdFromRequest(request);
        if (!userId) return new Response("Sign in to Atlas", { status: 401 });
        const { currentLiveOwnerAuthority, liveMayPublish } = await import("@/lib/live-owner-authority.server");
        const authority = await currentLiveOwnerAuthority(userId);
        if (!authority) return new Response("Live authorization unavailable", {
          status: 503, headers: { "cache-control": "no-store" },
        });
        const { touchHub, hubPath, readerOpened, releaseOnEnd, closeHubForOwner } = await import("@/lib/live-hub.server");
        if (!touchHub(userId, params.hubId, authority)) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
        // While this read is open the hub knows a tab is reading (it checks Home on the server only then).
        const ownerAbort = new AbortController();
        const done = readerOpened(userId, params.hubId, () => ownerAbort.abort());
        request.signal.addEventListener("abort", done, { once: true });
        try {
          // A local owner withdrawal must cancel an in-flight upstream fetch,
          // not just a response whose body was already returned by the proxy.
          const proxyRequest = new Request(request, {
            signal: AbortSignal.any([request.signal, ownerAbort.signal]),
          });
          const res = await proxyStream(cfg, hubPath(params.hubId), proxyRequest);
          if (ownerAbort.signal.aborted) {
            await res.body?.cancel().catch(() => undefined);
            done();
            return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
          }
          // An authorization withdrawal might have happened during the
          // remote stream request. Do not expose private retained chunks.
          if (!(await liveMayPublish(authority))) {
            closeHubForOwner(userId);
            await res.body?.cancel().catch(() => undefined);
            done();
            return new Response("Live authorization unavailable", {
              status: 503, headers: { "cache-control": "no-store" },
            });
          }
          if (ownerAbort.signal.aborted) {
            await res.body?.cancel().catch(() => undefined);
            done();
            return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
          }
          if (!res.body) { done(); return res; }
          // Every actual HTTP stream chunk is checked against canonical
          // owner+grant+generation; no remote success is cached.
          const authorizeChunk = async () => {
            const allowed = await liveMayPublish(authority);
            if (!allowed) closeHubForOwner(userId);
            return allowed;
          };
          const body = releaseOnEnd(res.body, done, ownerAbort.signal, authorizeChunk);
          return new Response(body, { status: res.status, headers: res.headers });
        } catch {
          done();
          return new Response("Live updates are unavailable", { status: 502, headers: { "cache-control": "no-store" } });
        }
      },
    },
  },
});
