# Atlas device cache — Phase 3: browser proof and OAuth grant partitioning
2026-11-30 · stacked draft on PR #337 (which is stacked on PR #336) · **not merged, migrated, or deployed**

## Purpose and source of authority

A previously signed-in Atlas user can revoke Fedizen and reconnect another OAuth grant to the *same* Fedizen handle. A handle check cannot distinguish the grants, and an IndexedDB timestamp cannot prove provider visibility or moderation. No client fingerprint, timestamp, revision or cached item is evidence that Fedizen currently authorizes a private read.

This phase introduces a **random database-backed cache partition version**, not an authorization token. It is generated on OAuth completion and automatically rotated by PostgreSQL whenever the bearer, granted scopes or account handle changes. It is safe to expose because it conveys no session capability and is not derived from the raw bearer. Every cached feed and indexed post is partitioned by Atlas UUID, Fedizen handle **and** this exact random grant generation; the durable cross-tab fence from PR #337 remains mandatory.

## Implementation

- Migration: `supabase/migrations/20261130131540_fedizen_device_cache_generation.sql` adds `cache_generation uuid NOT NULL DEFAULT gen_random_uuid()` to `fedizen_connections`. A row trigger rotates the value when bearer/scope/handle changes. Explicit renewal rotates it **even with the same strings**; the usual signed-in OAuth flow saves the nonce before the result becomes available.
- Server status: `getFedizenDeviceCacheStatus` requires the Supabase-authenticated owner, has no browser-supplied user ID, and reads the CURRENT row in the database instead of `tokenFor`'s 15-second process cache. The status returns only handle, ability flags and the opaque version—never a raw bearer or bearer fingerprint.
- Migration unavailability or DB error **fails closed for browser persistence**. Normal Fedizen functions continue working through their existing authenticated paths; the browser does not treat an old localStorage/IndexedDB copy as authorized.
- `readDeviceFeed`, `readIndexedPost` and `writeDeviceFeed` require the exact grant generation. Old v1/v2 rows that lack it are ignored, rather than migrated into a new grant. Both grant version and durable on-disk deletion fence must match on every write.
- The shared browser hydrate hook invalidates its account-scoped TanStack cache when either the current Fedizen handle **or** its grant version changes. The same-handle regrant case is covered by a regression test.
- Real Chromium browser acceptance is now a CI gate. `tests/browser/device-cache-matrix.html` exercises an authentic IndexedDB v1→v2 upgrade, upgrade blocking, account isolation, generation mismatch, a suspended iframe with an old write witness, and BroadcastChannel/storage-event delivery; the child iframe has an independent JavaScript epoch. This is no substitute for actual multi-tab WebKit/Firefox testing.
- A disposable PostgreSQL CI test applies the migration twice (idempotence) and exercises bearer/scope/handle changes and explicit same-bearer renewal against Postgres 16. No production DB is modified in CI.

## Execution order

1. Apply migration to **staging Supabase only** and confirm the trigger/row field. Do not apply to production as an implicit side effect of a PR. An old application version can ignore the added column; the new version disables disk hydration if absent.
2. Run the exact commit's full Atlas+gateway CI, including new headless Chromium and PostgreSQL checks. Review all failures and the fetched job logs; do not treat a green superseded commit as current.
3. Review source for owner/identity races, IndexedDB transaction abort/blocked upgrade, suspended-tab revocation, grant-generation mismatch, and localStorage fallback. Obtain independent human review.
4. Deploy an isolated staging canary on the exact candidate SHA. With both approved disposable test accounts, verify cold/warm Home/For You/Local, same-handle and different-handle reconnect, simultaneous tabs, a blocked/muted account, instance/keyword filters, deleted posts, private posts, and HTTP 429/5xx; remove/clear cache immediately after a revoked grant.
5. Capture sanitized per-screen first-safe-content latency, Fedizen upstream read/429 and local refusal counts, CPU/RSS, and storage use. Compare to an immutable baseline with equal normal-navigation workloads and one Railway replica, as in `docs/ATLAS_FEDIZEN_CONTROLLED_STAGING_ACCEPTANCE.md`. No burst tests against live Fedizen.

## Outstanding and stop conditions

**Not proven yet:** Fedizen-side block/mute updates made outside Atlas, deleted/tombstoned posts, unlisted/follower-only visibility, native Bonfire GraphQL authorization, multi-replica invalidation, or complete WebKit/Firefox cross-tab behavior. The grant version is an important partition witness but cannot attest to those other mutable facts. In particular, **do not implement a 304/unchanged response for Home/For You based only on matching this nonce**. Independent, server-owned moderation/audience/content revision and recovery contracts are required before bypassing live authoritative evaluation.

The existing `fedizen-integration` protected acceptance environment and live scripts use operator consent and execute **on main only**. Never expose protected OAuth test secrets to a PR workflow or treat a run against current main as proof for this unmerged branch. Use a controlled staging deployment before merge.

**Fail/rollback:** any wrong-account or previous-grant content, cached post surviving a confirmed block or deletion, missing production migration causing a broken normal feed, storage quota growth, unbounded IndexedDB upgrade, extra Fedizen 429 storm or increased local refusals, or credential/body leakage in logs. Keep all three stacked PRs as drafts until independent security acceptance and performance evidence exist.

## Links

- Base PR #336: `perf/indexed-device-feed-cache-20261130`
- Base PR #337: `perf/device-cache-phase2-home-invalidation-20261130`
- This phase: `security/cache-grant-witness-browser-contract-20261130`
- Shared performance acceptance: `docs/ATLAS_FEDIZEN_CONTROLLED_STAGING_ACCEPTANCE.md`

