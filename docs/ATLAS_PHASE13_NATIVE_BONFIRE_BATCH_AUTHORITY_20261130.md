# Phase 13 — Bonfire-native GraphQL owner-grant and local moderation fence

**Date:** 30 November 2026. **Status:** draft, unmerged, undeployed,
`ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS` and native GraphQL remain OFF in production.

## Why this is a distinct gate

Phase 10/12 secured primary REST Home and other reading batches but an
opted-in client can also call Bonfire's native GraphQL `Me`,
`myFeed`, `notifications`, Home continuation and GraphQL-only latest
previews. Native Home can then hydrate up to 20 status cards through REST.
That entire sequence previously checked the linked identity but not a
durable cross-process Atlas grant on **both sides** of the entire read.

A separate Railway replica could delete/reissue the OAuth consent while
the first worker was validating Me, waiting on Fedizen's GraphQL request,
or enriching a previously read status. Client-supplied
`expectedAtlasUserId` is only an intent guard; it cannot authorize a token.

## Implemented

- A **server-only** `src/lib/bonfire-native-owner-authority.server.ts`
  helper obtains the authenticated owner's process-cached token then
  delegates one entire asynchronous batch to
  `authorizedOwnerReadBatch(ownerId, token, operation)`. That preflights
  the canonical PostgreSQL consent generation and postflights via the
  service-role-only `atlas_fedizen_grant_matches` RPC when the
  `verified` witness flag is enabled. The local read/moderation epoch is
  rechecked **after** the awaited SQL call. No extra SQL per status.
- Applied independently to all four native endpoints:
  `getNativeBonfireSnapshot`, `getNativeBonfireHomeContinuation`,
  `getNativeHomeDetails`, `getNativeBonfireHomeLatest`.
  The guard wraps the already verified native account lookup, GraphQL
  reads, REST status hydration, author enrichment and final response.
- A missing connection returns `disconnected`, while failed/unavailable
  ownership returns `unavailable` and **zero posts or notifications**.
  Definitive native account or permission denial remains authoritative.
  Legacy mode adds no PostgreSQL checks; a same-process mutation still
  fences publication. The existing separate native GraphQL operator
  feature switch `ATLAS_BONFIRE_NATIVE_GRAPHQL_READS=verified` is
  unchanged.
- The privileged helper is only dynamically imported by the native
  server functions so raw token access does not get exposed through their
  browser-importable flag helper. No new public RPC or browser token is
  introduced.

## Regressions and performance

`tests/native-owner-batch-authority.test.ts` injects two independent
owners, missing grant, revoked grant during hydration, DB outage,
and one 20-card hydration + GraphQL feed to verify **one witness per
batch** and no unauthorized dispatch. Source-contract checks require
all four actual server functions to gate before Me and return no body
on negative authority.

The native connector still performs a separate Me query before Home
for linked-account proof. Replacing that with a cached identity would
require provider-issued owner identity and moderation revision tokens
that Fedizen does not yet guarantee; **do not silently remove it**.
Measure p95 safe-first-paint and provider GraphQL/REST 429 under two
Railway workers before enabling the existing native flag.

## Out-of-scope / production blockers

- This is **point-in-time** current-owner verification, not a durable
  transaction lock spanning network delivery. A disconnect can commit
  after a positive final SQL check. Issue #325 stays OPEN until
  transactionally consistent provider/owner fencing covers every path,
  including live hub, For You, search, profile/group and sidecar writes.
- Native GraphQL `myFeed` does not attest a complete revision of old
  pages after external ActivityPub deletion/audience/moderation changes.
  Provider issue #344 remains OPEN.
- No real two-consented-owner Fedizen acceptance, multi-replica race/
  restart verification, privacy or scaling measurements, human review or
  production deployment is represented by these offline tests.
- Maintain the 54/minute shared REST headroom and existing GraphQL
  budget, explicit 429 cooldown, bounded retries only for idempotent
  queries, no retries for ambiguous mutations, no private response
  caching as an authorization witness, and the existing REST fallback.

## Codex-derived client replay hardening

A native REST+GraphQL authority check that fails due to Atlas's missing
owner-grant row, mismatched consent generation, or PostgreSQL outage must
NOT be conflated with an ordinary GraphQL 503. The native batch helper
returns `authorization-unverified` with no bodies in this case. On initial
Home load, cursor continuation, delayed status hydration and native
new-post polling, the client then fences owner device caches and disables
the old native snapshot for that consent generation. The native Home
presentation selector also **synchronously renders zero REST/native posts
and notices** when this status arrives, rather than waiting for an effect.

An ordinary upstream GraphQL `unavailable` remains a temporary provider
failure and preserves the existing REST fallback; it does not assert OAuth
expiry or force a reconnect. No new provider query was added to diagnose
the failure. Source and pure presentation tests cover the distinction.
