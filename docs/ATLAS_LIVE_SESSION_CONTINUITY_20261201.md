# Live session continuity and retained-hub read-epoch fence

**2026-12-01 | PR follow-up to deployed #371 | release gates #325 and #344 remain OPEN**

## Two distinct late-read hazards

1. A hub created under a valid Supabase/Fedizen owner session survives a
   local moderation or feed-read epoch invalidation. An existing
   `/api/live-stream/:hubId` URL could previously pass a newly valid
   same-bearer/same-consent owner witness, without checking that the
   **original hub's** read epoch remained valid. The old event log must
   not be treated as freshly authorized merely because the OAuth token
   is unchanged.
2. A long-lived browser live stream verified the Supabase JWT and Auth
   session only at HTTP connection admission. A Supabase sign-out could
   occur while the SSE or Durable Stream HTTP response stayed open.
   Local Fedizen OAuth grant withdrawal does not occur with every
   Supabase sign-out, so owner-grant checks alone cannot catch this.

## Changes

- `authorizedTouchHub` checks the **original** hub's private
  `LiveOwnerAuthority.mayPublish()` before replaying its old ID when
  `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified`. A stale read epoch,
  canonical grant withdrawal, missing authority or SQL failure denies
  and retires the hub; owner B is unaffected. Revalidate the local
  by-ID mapping after the async check to reject replaced/closed hubs.
  When the rollout flag is OFF, this adds **no extra SQL RPC**.
- `liveSessionFromRequest` keeps the already verified Supabase access
  token, its subject and session ID strictly server-side. Continuation
  checks call the existing `confirmLiveSession` Auth check with the
  exact original token, never a newly refreshed token from the browser.
  JWT expiry independently denies continuation. Long-lived streaming
  requires a nonempty signed Supabase `session_id` claim, so malformed or
  legacy tokens cannot force a fresh Auth round-trip on every chunk;
  ordinary one-shot API authentication retains its existing behavior.
- Each direct SSE and retained HTTP reader rechecks its own captured
  Supabase Auth session before exposing new private bytes. A watcher
  checks idle connections every 15 seconds even without Fedizen events.
  Timeout or Auth 401/403/error refuses and aborts only that reader,
  not a still-authorized stream for another session/owner.
- Checks are bounded by a 2.5-second timeout. The existing 15-second
  per-session positive Auth cache and singleflight requests cap
  steady-state external Auth reads, rather than doing one network
  request per SSE heartbeat, provider event or Durable Stream HTTP chunk.
  `watchLiveSession` never overlaps ticks and cleans its timer on
  response close, client abort and cancellation.

## Acceptance and limits

- Exact-head TypeScript, security tests, app/Device Lab builds,
  disposable PostgreSQL gateway and CodeQL must pass. Tests cover
  same-consent stale hub URLs, delayed witness close races, two owners,
  signed-out/expired/mismatched JWT, offline Auth, idle revocation,
  timers stopped on cancel, buffer discard and Auth request count.
- The existing **up to 15-second Auth confirmation cache** means logout
  is not an instantaneous stream revocation guarantee, particularly
  across replicas. The 15-second watcher is a bounded idle-liveness
  containment, not a linearizable logout-to-byte protocol.
- Still unproven: end-to-end two consenting accounts, two **real**
  Railway web replicas, signed-out reader in flight with delayed SQL,
  throughput and p95 under many tabs, session burst/coalescing, the
  final SQL-to-HTTP network delivery race, other personally authorized
  routes and Fedizen's older-window visibility revisions.
- Fedizen's immutable content/moderation revision contract (#344)
  is a provider responsibility; Atlas cannot reconstruct it by
  checking the first page or a user's OAuth grant.
- **Do not enable** `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS` until
  multi-replica acceptance and independent security review. This
  implementation is scoped to browser live reads and does not close
  #325 or #344.
