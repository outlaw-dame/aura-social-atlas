# Native Bonfire authorization: grant validation before and after private reads

**2026-12-01 — feature OFF until release acceptance.** This is a follow-up to merged #362; neither #325 nor #344 is resolved.

## Why this is required

The server's native GraphQL APIs were verifying linked Fedizen identity via `readNativeBonfireMe`, but a stale process-local `tokenFor(owner)` can outlive a disconnect committed on another Railway replica. A valid GraphQL identity is **not proof that Atlas still has owner consent**. Furthermore, after the Me lookup succeeds, an in-flight Home/detail/profile read may finish after the canonical grant is removed.

## Implemented boundaries

- `verifiedNativeBonfireConnection` uses the same `beginOwnerReadBatch` canonical SQL owner/hash/generation witness used for REST, **before it sends even the private GraphQL Me query**. It checks again after Me and carries a server-only publisher witness to handlers. A declined, missing, malformed or timed-out witness returns `authorization-required` with no token/body.
- All four native Home/notifications handlers recheck owner consent **after enrichment** and before returning any private posts/notices:
  `getNativeBonfireSnapshot`, `getNativeBonfireHomeContinuation`, `getNativeHomeDetails`, `getNativeBonfireHomeLatest`.
- `getNativeBonfireDetail` rechecks before releasing either profile or post.
- `getMyFedizenProfile` rechecks before releasing the profile; profile edit, image edit and server block **check before dispatch and again after the single-attempt mutation**. A mutation may have committed remotely even when the final response is suppressed; never automatically retry it.
- `beginOwnerReadBatch` exposes a **grant-epoch** check for mutations (`mayWrite`) alongside the existing **read-epoch** check (`mayPublish`). GraphQL mutations intentionally invalidate read epochs before and after sending; using the read epoch for the final mutation check would incorrectly fail every legitimate successful write. Grant epochs survive ordinary mutation invalidation but rotate on disconnect/reconsent. Both paths recheck canonical SQL when the rollout is verified.

## Review/acceptance

- Unit tests use an injected server-only witness to simulate grant refusal before GraphQL Me, withdrawal during the Me request, and revocation before a later private handler response. Mutations are simulated to prove their own read-cache invalidation doesn't falsely fail the grant-epoch witness.
- Static source assertions enforce each covered private handler's pre/post witness wiring. Full Atlas, Device Lab, disposable PostgreSQL, CodeQL and gateway exact-head CI required.
- `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified` remains **OFF**. Production requires a two-account/two-Railway-replica consented canary, measured end-to-end first-safe-byte p50/p95 and SQL RPC count/latency, DB errors, owner disconnect/reconnect and timeout/restart behavior.
- **No transactional byte-delivery lease:** a revocation may commit after the final SQL check and before the network response is delivered. The remaining REST mutations, profile/status feeds and user-specific non-native handlers still need per-route coverage. Fedizen's authoritative older-window moderation, content change and audience revision contract (#344) also remains unresolved.

Do not flip the witness flag for all routes based on a review of this native subset. The project no longer uses Lovable; all SQL authority belongs to the Railway-linked Atlas Supabase project, not the retired legacy database.
