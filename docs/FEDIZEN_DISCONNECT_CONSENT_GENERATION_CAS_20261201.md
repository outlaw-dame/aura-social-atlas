# P0 #325 — generation-fenced consent withdrawal (incremental security gate)

**Candidate:** stacked on [PR #355](https://github.com/outlaw-dame/aura-social-atlas/pull/355). **NOT merged or deployed**. Atlas remains a Bonfire client; all grant authority is Atlas's existing Supabase `fedizen_connections` table. Fedizen's own OAuth server remains the remote issuer.

## Security finding and correction

The original SHA-256-only `atlas_disconnect_fedizen_grant(uuid,text)` handles a **different bearer**, but not a new OAuth consent that receives the **same bearer**. Schedule:

1. Worker A reads grant bearer `T`, generation `G1` and is delayed.
2. Worker B completes a new owner-consented OAuth exchange and saves `T` again with generation `G2`.
3. Worker A's SHA-only CAS sees `T` and incorrectly deletes the NEW consent row.
4. A delayed remote revoke can additionally revoke the renewed grant.

The candidate introduces `atlas_disconnect_fedizen_grant_generation(uuid,text,uuid)`. One owner-indexed atomic DELETE requires the exact old **full SHA-256 bearer fingerprint AND cache_generation**. Missing migration, invalid UUID, SQL error or false CAS fails closed before any remote revoke. The handler first performs a bounded **generation-only owner preflight** before process-local bearer retirement: a delayed old-tab request known to target a replaced consent must not poison the current process's newly accepted bearer. After that admission check, it captures bearer, issuing client ID and consent generation from **one canonical database row read** and performs the atomic v2 CAS, which independently handles changes that commit between the preflight and DELETE. This preflight is not a distributed lease and can race with reconsent; that remaining corner case is a tracked #325 limitation. If the database is unreachable, returns an error, reports invalid metadata or confirms the old row is absent, Atlas **retires the process-cached bearer** locally without attempting remote revoke. By contrast, an explicitly confirmed *different/newer* consent refuses the stale request **without retiring that replacement**. Neither path claims canonical revocation without a successful v2 SQL CAS. The registered OAuth app's secret remains read only **after** successful local withdrawal; unknown issuer metadata does not cause scans of unrelated client credentials.

A new database trigger rotates the random `cache_generation` on **every owner connection UPDATE**, including a no-op-looking OAuth upsert with identical bearer, scope and handle. This conservatively invalidates caches on other connection updates as well. Existing grants receive a generation through the migration's default. No bearer, raw client secret or private post is published in the browser or logged.

## Migration / rollout order

1. Review migration `supabase/migrations/20261201043000_fedizen_disconnect_consent_generation.sql`. It is **Atlas application-control-plane only**. The migration is idempotent and should run against an isolated test environment first; it changes the generation trigger and adds a service-role-only v2 RPC. Existing v1 RPC remains for currently deployed callers.
2. Run disposable PostgreSQL `scripts/test-fedizen-disconnect-generation-postgres.mjs` after the preceding ownership/CAS fixture. It replays migration twice, verifies function ACL/invoker, proves same-bearer reconsent rotates generation and that old v2 CAS fails from an independent connection, while current v2 CAS succeeds without touching another owner.
3. After latest-head full CI and independent review, **explicitly** apply the migration to the intended Atlas environment and verify permissions and same-bearer rotation with **disposable owned test rows only**. Never direct the CI fixture at a real project.
4. Deploy the exact candidate app **only to a consented isolated staging environment**. Verify two real Atlas/Fedizen owners, two Atlas replicas, simultaneous reconnect/disconnect, remote revoke timeout/failure, process restart, transient DB outage and old in-flight HTTP responses. Preserve provider rate budget, reject unknown grants, and compare p50/p95 plus SQL query counts against the existing baseline. Keep the old v1 caller's retirement as a separate audited migration only **after** all callers are v2.
5. Request independent security review of the exact source and schema. **Do not merge to production, enable hidden #346–350 flags, or claim #325 resolved** from synthetic tests.

## Proof boundaries

This fix closes **local deletion of a same-bearer renewed consent by a stale CAS**. It does **not** guarantee the external provider did not revoke an identical reissued bearer after the final no-reconnect check; remote revocation and local DB row replacement still lack a shared transactional primitive. A provider would need generation-scoped token revocation semantics, a concurrency barrier, or a policy that never reissues the same bearer. It also does not close:
- stale private reads on a second worker (15-second in-memory token cache);
- a SQL witness becoming invalid between its final result and HTTP response delivery;
- the missing provider-wide content/visibility revision for old Home pages (#344);
- the need for an independently administered reviewer and two-owner, two-replica real acceptance.

The separate draft Phases 10–14 provide OFF-by-default read-witness groundwork. Avoid enabling them or marking them as deployed merely because this local disconnect fix passes.
