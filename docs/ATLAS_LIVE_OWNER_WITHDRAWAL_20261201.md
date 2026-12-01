# Local live-stream owner withdrawal containment

2026-12-01 — incremental P0 #325 mitigation, not production certification.

## Exact scope

Atlas's personal live updates have two transports: a per-tab fallback SSE route
(`/api/live`) and a per-owner Durable Streams hub
(`/api/live-stream/session`, `/api/live-stream/:hubId`).
Both can hold authenticated provider connections after a token has been
read from the 15-second Atlas process cache. Deleting that cache alone cannot
terminate already established WebSockets or SSE subscriptions.

`openUpstream` now registers only a per-owner closure (never the bearer).
`closeLiveUpstreamsForOwner` closes **this worker's** direct fallback and
hub upstreams. `closeHubForOwner` invalidates the current owner hub ID, aborts active
same-worker HTTP readers (discarding already-buffered private chunks), stops
its timers, and closes its owned stream. Both live transport modules register with a tiny synchronous, server-only
owner-change notification bus. `beginConnectionChange` and `forgetConnection`
notify the already-loaded transport subscribers without importing them, so a
failed optional live-module load cannot block canonical PostgreSQL withdrawal.
The active registry removes closures on normal and failed termination.
A different owner remains live; late WebSocket events after local withdrawal
are suppressed by the existing `closed` guard.

## Acceptance and exclusions

- Tests: two owners, owner-isolated socket close, idempotent close, late
  WebSocket event containment, per-owner hub eviction, active reader abort
  before the backing stream closes,
  connection-change source contract. TypeScript, full Atlas/gateway, CodeQL,
  SSR/Node tests and Railway staging deployment must pass on the exact head.
- **Not distributed**: a hub/socket on a different Railway process is not
  notified by this local registry. Current staging has one web replica.
- `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS` remains OFF. Long-lived live
  streams still need a verified canonical owner grant at establishment and
  during delivery, revocation fencing across replicas, bounded checkpoints
  and measured two-owner/two-replica acceptance. Keep #325 OPEN.
- This does not certify post/content audience revisions from Fedizen: #344
  remains OPEN. Never replay old private event bodies as proof of current
  visibility. OAuth issuer revocation remains independently best effort.

No new dependency, secret, migration, extra database read, provider request,
or background polling is introduced by this local containment change.
