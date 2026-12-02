# Atlas P0: withdraw Fedizen grant before remote OAuth revocation

**Date:** November 30, 2026 Eastern. **Branch:** `security/fedizen-withdraw-before-oauth-revoke-20261130`. **Scope:** narrowly extract one proven security fix from the separate unmerged Phase 10–14 stack, without its feature flags or database migration.

## Previous failure mode on deployed main

The existing `disconnect(userId)` locally retired the process-known token, then awaited Fedizen's external `POST /oauth/revoke` (up to 8 seconds per OAuth client registration) **before** executing `atlas_disconnect_fedizen_grant` on the canonical `fedizen_connections` row. A different Railway replica could continue to obtain that still-present grant until the remote operation returned, including when the issuer never confirms revocation. The process-local `changingConnections` set does not cross replicas.

## Fix and durable invariant

The connection change still begins with local token/moderation fencing and a server-only `connectionFor` read. To preserve the issuing OAuth registration, only its `client_id` is read from the old owner row. **The potentially slower lookup of OAuth-app secrets and any legacy fallback registration scan is delayed until after the successful atomic deletion.** The handler then calls `withdrawThenRevoke`:

1. **Withdraw** with one service-role `atlas_disconnect_fedizen_grant(p_user_id, p_grant_sha256)` RPC, matching the exact old bearer hash atomically. Missing migration, SQL failure or false CAS means the remote revoke callback **never starts**. A concurrent replacement cannot be deleted by the old token's SHA. No raw bearer travels in a URL, log or client response.
2. **Fence the local process immediately after the successful CAS** via `forgetConnection(userId)` and `retireAccountGrant(key)`; the owner row has already been removed from PostgreSQL.
3. **Only then** attempt bounded, best-effort `revokeFedizenToken(token, apps)`. It uses the issuing OAuth client's credentials and the fixed Fedizen origin. The known issuer is preferred; legacy fallback examines at most **four** newest registrations in a single query, and outbound revocation attempts are capped at four with a **12-second aggregate timeout** (no unbounded account-wide scan). If optional registration metadata cannot be read, Atlas still reports the local disconnect and `{revoked:false}` instead of restoring or reauthorizing the old grant. No automatic replay of ambiguous remote writes.

The coordinator is a pure, minimal two-callback helper so tests can freeze the remote request **after** the local CAS: the other owner remains unchanged, the stale row is demonstrably gone, rejected CAS means zero revoke traffic, and a remote failure cannot roll back Atlas authority.

**Disposable database acceptance fixture:** `scripts/test-fedizen-disconnect-postgres.mjs` opens **two independent PostgreSQL connections** after applying the real ownership/CAS migrations. It pauses the simulated remote issuer after the writer's committed SHA-256 removal, then has the independent reader confirm the old row is absent and a second owner's row still exists. It also verifies stale CAS cannot revoke a replacement grant. The fixture refuses non-local/non-disposable connection URLs; no real OAuth request is sent. The `Fedizen OAuth ownership migration integration tests` GitHub Actions workflow now runs it on any disconnect-helper/handler change.

## Issuer-metadata uncertainty containment

Further review found that the post-CAS OAuth-registration selection treated an unavailable or malformed issuing-`client_id` read exactly like a verified legacy `null` value. Likewise, when a **known** issuer registration was absent, the selection could fall through to unrelated recent registrations. That is not a valid basis for remote token revocation, especially during consent rotation.

The handler now distinguishes **known** (nonempty issuer ID: attempt only that registration), **verified legacy** (literal SQL `null`: at most four bounded fallback registrations), and **unknown** (SQL error, absent row, missing/malformed issuer field: no remote revoke). If the known registration cannot be found/read, do not attempt unrelated credentials. The exact old grant still gets locally withdrawn first through PostgreSQL CAS; the response reports `revoked:false` if issuer revocation cannot be verified. This is fail-closed, with no new provider calls or retry and no impact on a separate account's grant.

## Known residuals / no false release claim

- **#325 remains OPEN:** another replica might hold the old OAuth bearer in its 15-second token cache or a private batch until a durable, enabled grant witness rejects it; the unmerged Phase 10–14 SQL pre/postflight is OFF and itself cannot close the final delivery race. The local-first CAS removes the long *remote revoke delay* from the canonical DB row, not all stale-body/stream risks.
- **#344 remains OPEN:** current provider does not expose an accepted durable, owner-scoped revision for already cached older posts after edits, deletes, audience or moderation changes. Grant deletion is not a content revision.
- Remote bearer revocation's best-effort status remains separate from Atlas's local deletion. A previously issued bearer might still be valid directly at Fedizen if its issuer is unreachable; OAuth owner should be able to revoke it at Fedizen.
- One indexed `client_id` metadata lookup happens before the atomic CAS, while the old row exists. Credential lookup and any legacy registration scanning happen **after** CAS. This removes the potentially long credential lookup and remote issuer wait from the canonical grant visibility window, but cannot certify cross-replica linearizability during the two remaining DB reads. Further work must include a fully fenced distributed owner-grant admission contract.
- An OAuth provider unexpectedly reissuing the exact same bearer during concurrent reconnection, provider 401/403 behavior and two-real-Railway-replica failure tests remain mandatory acceptance scenarios. No assertion of completed production certification without them.

## Acceptance and risk controls

The candidate is isolated from the stacked security branch; it uses the already present SQL CAS migration, has no additional persistent state or dependency, sends no new external request, and never retries remote mutations. Test locally/CI: `bun test tests/fedizen-disconnect-order.test.ts tests/fedizen-grant-retirement.test.ts`, full Bun security tests, TypeScript, Atlas and Device Lab builds, and the separate disposable PostgreSQL migration/two-session acceptance job. Require independent exact-head security review of the caller, auth ownership, branch protection, tests and migration ACL; then two consented accounts across actual replicas, slow/failed issuer and concurrent rotation under staging before claiming #325 done. Do not enable dormant Phase 10–14 features or migrate production as part of this extraction.
