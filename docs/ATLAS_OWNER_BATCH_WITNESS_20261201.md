# Atlas private batch owner-grant witness — staged incremental gate

**Status: OFF by default.** Release gate #325 remains open. Provider-wide older-window revisions #344 remain missing.

## Threat model

An Atlas server handler can capture a Fedizen bearer, wait for another async task, and then start a new private GET after another Railway replica has deleted the canonical Supabase `fedizen_connections` row. A process-local token retirement ledger or 15-second connection cache is insufficient. A Bonfire OAuth revocation timeout is not an owner authorization lease.

This change extracts a narrow independently testable part of the Phase 10 witness work rather than merging its unreleased feature stack:

- `atlas_fedizen_grant_matches(uuid,text,uuid)` is a **service-role-only, SECURITY INVOKER** indexed owner-row boolean RPC. It compares SHA-256 of the canonical bearer, owner UUID and consent generation without returning a bearer.
- `beginOwnerReadBatch(context.userId, t)` captures the original process-local read epoch and, with `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified`, checks canonical SQL **before** any provider batch starts. Missing version, SQL failure, refusal and invalid current epoch return null; none grants permission to contact Fedizen.
- `ownerBatch.mayPublish()` checks the exact owner/generation and local read epoch immediately before a handler returns personally authorized bodies. It checks the local epoch both before and after the async SQL response, catching same-process social mutations during database latency.
- The five protected endpoints are `getFedizenHome`, `getFedizenMessages`, `getGroupedNotifications`, `getFedizenHomePage`, `getFedizenHomeLatest`. Combined statuses in the latest-Home handler now also withhold successful Home posts if the parallel notifications read returns 401/403.
- This is **two database RPCs per private batch** when verified, not per post. The OFF mode retains process-local epoch fencing without introducing SQL traffic. No second social authority or user DB mirror is introduced.

## Evidence and limitations

Disposable PostgreSQL tests use **two independent connections** to prove immediate cross-session withdrawal, owner isolation, wrong hash, same-bearer reconsent, no grants for anon/auth and service-only EXECUTE. Deterministic Bun tests cover old bearer late-start, concurrent owner B, SQL errors, unexpected responses, a local epoch changed during the SQL wait, and post-provider local deletion/mutation.

This **does not** prove a linearizable response-delivery boundary. The canonical grant may be deleted **after** the last witness and **before** bytes reach the client. Other private endpoints (native GraphQL, tag/list/For You, Spotlight and writes) are not all gated by this incremental wrapper. Do not describe #325 as closed or flip the rollout flag based on these tests. The provider does not furnish complete older-window deletion/edit/audience/moderation revisions (#344).

## Staging acceptance before feature enablement

1. Verify production source migration and actual database ACL on the **Railway-connected Atlas Supabase** project, not any retired Lovable backend.
2. Run two consented Fedizen accounts from two real Railway replicas; deny one, reconnect to same bearer if feasible, test pre-dispatch and in-flight revoke with delayed issuer response, independently active other account and process restart.
3. Measure p50/p95 safe first content, extra Supabase RPCs per page, provider 429/503, database fail-closed behavior and cancellation/memory/CPU, including rate budget mode.
4. Complete per-endpoint review and atomic delivery/race mitigation and obtain Fedizen's authoritative older-window policy revision contract before production permission certification.

The separate Phase 10 stack (#346, including the two-process fixture merged under #358) should be reconciled against this extracted module rather than merged blindly over newer `main`.
