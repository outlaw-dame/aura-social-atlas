# Atlas Fedizen owner-grant retirement gate (2026-11-29)

**Scope:** Atlas's Bonfire/Fedizen OAuth connection control plane. Atlas remains a client; Fedizen is the authority for posts, identity, federation and moderation. This document does **not** certify production or live privacy acceptance.

## What the P0 investigation found

The prior code retired old token-hash read generations *after* asking Fedizen to revoke a bearer (an external call which may block). An owner handler that had already captured that bearer could begin a first GET during the interval, especially after the 15-second connection-cache TTL. Another route could reactivate a locally retired hash from a DB lookup that saw a still-present row after a failed delete. See issue #325.

## Candidate implementation (PR #326)

1. Owner transition begins with an immediate synchronous local hash fence. The owner is denied while a connect/disconnect mutation is in progress, with a per-owner overlap guard. Other owners are unaffected.
2. A local retirement cannot be undone by tokenFor's ordinary 15-second Supabase lookup. Only a fresh validated OAuth grant **and successful DB upsert** can activate that hash.
3. A bounded active-grant ledger retains the last hash even after TTL eviction. **At capacity, a new owner's admission is refused without retiring a live existing owner.** Disconnect frees an active slot; retirement tombstones remain separate. This is a conservative single-process behavior, not a substitute for distributed leases.
4. Disconnect revokes the current Fedizen token on a best-effort basis and then calls `atlas_disconnect_fedizen_grant`. This PostgreSQL `SECURITY INVOKER` service-role-only function matches `user_id` and the **full SHA-256 fingerprint of the exact old bearer**, then deletes it atomically. A zero-row result is a conflict and is not reported as success.
5. Raw bearer values **must never** be sent in PostgREST query strings, browser-visible payloads, logs or diagnostic metrics. The new RPC request body contains a one-way fingerprint, not the original token.

## Database rollout (required BEFORE code deployment)

Canonical SQL: `supabase/migrations/20261129233000_fedizen_grant_atomic_disconnect.sql`. Apply this same migration to the two independent Atlas Supabase projects as appropriate; do not assume Railway staging and Lovable preview share a database. **Do not deploy PR #326 code to an environment without the function.** A missing function must fail closed, not fall back to owner-only DELETE or a bearer URL filter.

For each environment, with an authorized operator:

- Confirm the project and its `fedizen_connections` schema, service role privileges, expected PostgreSQL version and existing migration history. Do not export OAuth secrets.
- Apply migration and check `pg_proc.prosecdef = false`; `anon` and `authenticated` must have **no EXECUTE**, `service_role` must have EXECUTE. Do not grant table access to browser roles.
- Rehearse exact-hash, wrong-hash, a concurrently replaced token, cross-owner isolation, and repeat deletion on a disposable Postgres database, never with real account tokens. `scripts/test-fedizen-owner-migration.mjs` and `.github/workflows/fedizen-owner-migration-test.yml` cover this.
- Deploy the reviewed Atlas commit to one staging replica and complete a **consented** logged-in test: pending read, disconnect while remote revoke is slow or fails, late-start private GET/GraphQL/write refusals, session switching/reconnect, no blocked content in personalized discovery, successful new grant, and no unintended disconnection of another owner.
- Record redacted request rates, refusal types, upstream 429s, time-to-visible-moderated-content p50/p95/p99, CPU/RSS and any errors. Do not run aggressive load against Fedizen.

## Remaining blockers

- **Single-process scope**: the owner-grant hash map, tombstones, transition barrier and read epochs are **in-memory**. A second server replica, an alternate runtime (Lovable) or a process restart after a failed DB delete is **not** covered by the local fence. Before scaling, implement a durable per-owner grant generation/lease and demonstrate cross-process cancellation/recovery.
- A successful GitHub workflow, a healthy Railway deploy and an offline moderation fixture **do not** prove live-owner acceptance. Issue #325 remains open until real evidence exists.
- Browser session sign-out replay and owner A/B response-render isolation remain separate release gates; never imply that Fedizen disconnect alone revokes an existing Supabase login cookie.
- This PR does not change Fedizen's own server, add new federation authority, relax moderation filters, retry non-idempotent mutations, or increase staging replicas.

## Handoff

Repository: `outlaw-dame/aura-social-atlas`, PR #326, issue #325. Verify live head and current CI/review before merging. Keep all tests deterministic and redacted. Merge only after exact-head CI and review; coordinate migration **before** the application deploy to each environment. Leave the release gate marked open if live signed-in or distributed-lease verification is missing.
