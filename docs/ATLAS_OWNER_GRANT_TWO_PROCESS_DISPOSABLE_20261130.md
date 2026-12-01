# Distributed grant witness — two independent CI processes

**Status:** draft verification increment on [PR #346](https://github.com/outlaw-dame/aura-social-atlas/pull/346); **not a production acceptance certificate**.

## Precisely what the fixture proves

The gateway's existing *disposable* PostgreSQL 16 job first applies the production `atlas_fedizen_grant_matches(uuid,text,uuid)` SQL migration twice, checks `service_role` ACLs, and exercises owner-scoped positive and negative cases. The follow-on `discovery-gateway/ci/owner-grant-cross-process.mjs` now launches **two independent Bun OS processes**, each with its own PostgreSQL connection, while a third connection mutates only synthetic rows in `gateway_integration`.

The deterministic assertions prove:

1. Two separate owners' current bearer SHA-256 + `cache_generation` witness results are true concurrently; a cross-owner bearer cannot authorize.
2. The first worker continues running while the parent deletes owner A's canonical row (a stand-in for a failed remote OAuth revoke); its next SQL witness becomes false, while owner B remains authorized.
3. Recreating the owner A row with the **same bearer** but a new consent generation refuses the old witness. The new witness succeeds.
4. Restarting worker A cannot resurrect its old generation, while worker B remains continuously authorized.
5. An incorrect SHA-256 fingerprint is a completed SQL denial; a database error must never be treated as an approval in the application helper.

The test runs with strictly bounded wait/child processes and fixed owner IDs, never uses provider credentials, never sends an API request to Fedizen, cleans up all synthetic rows, and rejects database URLs other than `postgres://gateway_ci@127.0.0.1:5432/gateway_integration`. SQL checks are **one indexed owner-row RPC per individual acceptance probe**; the actual Home/thread application integration in #346 does **not** use one RPC per post, only one per batch publication. No private content or token is logged.

## What the fixture explicitly does NOT prove

- It does **not** launch two Atlas TanStack Start/Nitro HTTP replicas or test real sessions/cookies;
- It does **not** guarantee that a response cannot leave after the last SQL witness but before another replica commits disconnect;
- It does **not** certify all private endpoints; Home/thread are the currently covered caller paths in #346;
- It does **not** prove provider-side OAuth bearer invalidation, Bonfire's older content/edit/visibility revision (#344), or replay-safe multi-browser IndexedDB;
- It does **not** provide measured p50/p95 *user-visible* performance, 429 accounting, recovery under a real SQL outage, or an independent security review.

**Production gate #325 remains OPEN** until the current Atlas candidate deploys on two separate Railway replicas against the verified migration, under two deliberately consenting Fedizen accounts, with a real fault matrix, negative HTTP-body and unauthorized-request assertions, measured safe-content completion, provider-rate-budget enforcement, and independent exact-head review. The witness remains OFF by default; no automatic deployment or global rollout is permitted from the CI fixture.

### Operational notes

CI step `Prove durable owner grant across two independent worker processes` is downstream of the real migration, runs before backup/restore, and has a two-minute timeout. Inspect its fixed-key `PASS` summary rather than writing user identifiers, tokens or post bodies to artifacts. For live two-replica testing, first establish the real upstream egress topology and use a shared rate limiter or an explicitly bounded per-replica test allowance; two independent default 54/min budgets can exceed the connected Fedizen REST limit.

For the next implementation, fence *outbound dispatch as well as inbound publication* across all private transport paths and define an actual provider-side revocation invariant, not a stale process-cache threshold.