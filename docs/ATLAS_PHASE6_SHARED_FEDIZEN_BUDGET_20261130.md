# Atlas Phase 6 — shared upstream REST and GraphQL request budget

2026-11-30 · stacked draft on Phase 5 PR #340 · **additive migration applied to Supabase staging only; no Railway configuration change, no production migration, no release**

## Why

Fedizen (Bonfire's Mastodon-compatible API) enforces an HTTP request budget by outbound client IP address, not by the Atlas user. Atlas currently uses a bounded process-local 54 requests/minute sliding window. A second web process or worker on the same egress address can independently spend another 54, making that protection invalid. Its GraphQL endpoint has a separate provider allowance. This is a transport-level scale blocker before adding Railway replicas.

## Implementation

The additive SQL migration `supabase/migrations/20261130135419_fedizen_shared_budget.sql` creates one **service-role-only** table with **at most two keys** (`rest`, `graphql`). No account IDs, token hashes, API paths, post data, IP addresses or request bodies are stored. Every authorized claim is one timestamp in a bounded 60-second array (up to 54), and each pool has a database-clock Retry-After cooldown.

`atlas_fedizen_budget_claim(pool, class, limit)` is **atomic**: an INSERT-on-conflict for the two known rows, `SELECT ... FOR UPDATE`, a database-clock timestamp after the lock, prune of records older than 60s, then an in-transaction admission/count update. Budget classes:
- `priority`: up to the full conservative 54/minute, including strict moderation and mutations
- `ordinary`: up to 48/minute, reserving 6 for critical reads and writes
- `detail`: up to floor(54 × 0.6) = 32/minute
- `background`: up to floor(54 × 0.2) = 10/minute

`atlas_fedizen_budget_cooldown` propagates a real provider 429 independently to the REST or GraphQL pool, capped at 120 seconds and using PostgreSQL's clock. All function EXECUTE and table SELECT/UPDATE permissions are revoked from PUBLIC, anon and authenticated. Function security mode is INVOKER; only service_role is granted access. RLS is enabled with no browser-facing policies.

Server adapter `src/lib/shared-fedizen-budget.server.ts` is a single bounded, fail-closed RPC claim with a 3.5s timeout (no automatic retries) and redacted/limited error logs. The feature is **OFF by default**; only `ATLAS_FEDIZEN_SHARED_BUDGET=verified` enables it. All existing per-account read fairness, local queued reservation cancellation, breaker state and 429 handling remain. With shared mode enabled and database unavailable, no new outbound dispatch may bypass the global ledger.

Integration is at the actual send boundary:
- REST: first-page/continuation/detail/background/strict moderation reads, owner writes and media uploads
- GraphQL: authenticated and signed-out reads, every bounded query retry, and single-attempt mutations
- A delayed OAuth retirement after a shared claim wastes a conservative slot, **never** sends using the retired bearer. No write is automatically retried after an unknown outcome.

## Tests and release criteria

The disposable Postgres acceptance in CI must apply this migration **twice** and prove REST/GraphQL pool separation, class reserves, 429 cooldown, invalid argument refusal, service-role-only execution, and **eight concurrent independent PostgreSQL connections racing for the same 54 slots**. It must count actual accepted responses separately—not just the final ledger array length—to catch lost-update over-admission. Existing TypeScript/security/Chromium/production build/Device Lab/gateway suites still run.

Before staging activation:
1. **Completed:** applied additive migration only to `atlas-fedizen-staging`; confirmed recorded version `20261130135419`, RLS, no anonymous/authenticated table or RPC privileges, service-role-only execution and empty ledger. No Railway rollout.
2. Canary with one Railway web replica and one small disposable companion process to prove cross-process contention. Do not direct an unbounded load test at Fedizen: use only synthetic SQL admissions for saturation.
3. Verify ordinary Home/For You/Local, strict block/mute checks, REST writes/media, public GraphQL, owner private GraphQL and signed-out surfaces. Critical requests must remain responsive within the provider's actual limit.
4. Measure upstream 429 rates **and** Atlas-side `budget`/capacity refusals, shared DB RPC latency, database CPU/connections/WAL, first-safe-content timing, per-screen REST/GraphQL counts. Fail if request bursts move from provider to local refusals with an unresponsive interface.
5. Test Supabase unavailability, invalid RPC results, true 429 + Retry-After, grant retirement during claim, and shared cooldown propagation. Disabling `ATLAS_FEDIZEN_SHARED_BUDGET` is the rollback, but **do not scale beyond one process while disabled**.

## Known limitations

This cap is global only to processes sharing the **same Supabase staging/project database**. An external app/process bypassing the coordinator or a separate database with the same egress address would not be accounted for. Provider 60/min limit is an observed Bonfire configuration, not a universal ActivityPub requirement. PostgreSQL RPC adds one DB round trip to each real outbound request; do not enable without latency and operating-cost evidence.

This is admission control, not the server-owned audience/moderation/deletion revision needed for full Home/For You conditional synchronization or to skip Fedizen reads. Production remains blocked on independent review and actual staging privacy/operational acceptance.
