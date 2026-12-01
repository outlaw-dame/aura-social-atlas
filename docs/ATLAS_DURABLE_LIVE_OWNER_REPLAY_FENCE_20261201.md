# Distributed owner-grant checks for retained live event replay

**2026-12-01 — feature remains OFF.** This is a scoped #325 mitigation
developed from deployed `main` `5689810e`. Provider content revision #344
and the linearizable delivery guarantee are not solved.

## Confirmed previous gap

`/api/live-stream/:hubId` checked an authenticated Atlas owner and local
hub ID, but did not confirm the current canonical Fedizen connection row.
A remote replica could withdraw the owner grant while this worker continued
holding a previously authenticated hub and its Durable Stream. The stream may
retain personal event data for one hour. This is separate from the 15-second
process-cached bearer and cannot be solved by a local-only invalidation event.

## New boundaries

- The existing service-only `atlas_fedizen_grant_matches` PostgreSQL RPC
  checks authenticated Atlas UUID, full SHA-256 bearer and random OAuth
  consent generation. Missing migration, invalid grant, stale generation and
  storage failure fail closed. The guard uses the existing
  `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified` flag, which stays OFF.
- Direct SSE `GET /api/live`, hub session creation, and hub replay reads each
  require a current grant preflight. Hub IDs are explicitly bound to bearer
  fingerprint **and** consent generation. Same-bearer reconsent creates a new
  hub, never adopting an old stream.
- Hub HTTP proxy reads recheck after proxy setup and then before every chunk.
  A denied or failed witness retires that local hub, cancels upstream readers
  and errors the response stream to discard queued chunks.
- The upstream WebSocket/SSE path refuses mismatched captured bearers before
  provider egress and rechecks before each private provider event. A bounded
  64-event / 2-MiB pending queue stops overload instead of accumulating
  unbounded witness promises. WebSocket pre-handshake buffers additionally
  cap at 32 frames / 512 KiB; unfinished SSE events cap at 1 million chars. Server-side fallback Home polling validates before its
  provider request and after enrichment.
- When the flag is OFF, there is **no additional canonical DB read**. The
  established local owner-stream cleanup from PR #370 is preserved.

## Live staging control-plane inspection (2026-12-01)

Read-only SQL against the connected `atlas-fedizen-staging` Supabase
PostgreSQL 17.11 project confirmed the function exists, runs as
`SECURITY INVOKER`, checks full SHA-256 and consent generation, and is
`STABLE` with an empty search path. Its execute ACL is **service_role=true,
anon=false, authenticated=false**. The canonical connection row has a
non-nullable consent generation and an indexed unique owner UUID key.
Migration history includes `atlas_staging_owner_batch_witness_20261201`.
This is *schema and role evidence*, not a protected live two-account/
two-replica authorization witness acceptance or an excuse to enable the flag.

## Verification needed before changing the rollout flag

1. Confirm migration `20261201120000_fedizen_owner_batch_grant_witness.sql`,
   exact service-role-only ACL, owner-row index, and grant-generation CAS in
   the real, Railway-connected Atlas Supabase control plane.
2. Run two consented Fedizen accounts on **two real Railway web replicas**
   (staging currently has only one). Commit withdrawal on replica A while
   replica B holds a 15-second cached credential, an active upstream, an
   in-flight event witness and an already open/replayed Durable Stream.
3. Exercise reconnect with **identical bearer and new generation**, 403/401,
   Supabase timeout/outage, concurrent profile mutation, process restart,
   client abort, and independent unaffected owner B. Verify no old personal
   chunks are delivered after the subsequent failed SQL witness.
4. Measure first-safe-byte p50/p95, SQL RPC per active user and per event,
   stream chunk count/rate, concurrent-memory, CPU, DB pool utilization,
   429/503, reconnect and rate-limit behavior. One RPC per event/chunk is
   deliberately conservative but may be too costly for public rollout.
5. Independently review the exact implementation and accept end-to-end
   two-owner/two-worker evidence before enabling any production flag.

## Limits that are NOT closed

A PostgreSQL witness is a **point-in-time authorization observation**.
Revocation can commit after a successful witness and before the network
flush. This PR does not implement a transactionally fenced last-byte
delivery lease; issue #325 remains OPEN. Retained hub routing remains
process-local, so a session on one replica may read another's hub ID only
via 404/fallback. Fedizen's full older-page moderation/audience/edit/delete
revision contract is still missing (#344); these guards cannot certify
historical post visibility. Neither issue should be closed or feature flags
changed on synthetic tests alone.
