# Atlas device cache — Phase 4: policy-revocation and conservative persistence

2026-11-30 · draft stacked atop PR #338 → #337 → #336 · NOT merged or deployed; Supabase staging migration independently applied and verified.

## Why

A persisted feed is a replay of an old provider result. PR #338 ensures it belongs to the correct OAuth grant; that alone cannot attest to up-to-date moderation, audience, visibility, replies, deletion, or semantic policy. A successful block, mute, filter edit or deletion must not leave the old browser snapshot eligible for a future warm start.

## Changes

1. `src/lib/device-cache-policy.ts` centralizes **owner-specific** feed revocation. It synchronously invalidates this owner's IndexedDB generation (including delayed writes), publishes a metadata-only cross-tab invalidation, cancels in-flight owner feed queries, drops their first/older pages, and waits for the durable disk purge. Unrelated Atlas account data, profile settings and messages remain untouched in the acting tab; other tabs use the existing conservative sign-out-safe invalidation listener.
2. Call the helper after successful provider-side account block/unblock, mute/unmute, provider server block, Atlas server blocklist import/edit, delete/edit post, and Atlas keyword/semantic-filter add/edit/remove/expansion. Network failures never falsely count as success.
3. IndexedDB cacheable first-page snapshots require every card to have explicitly provider-reported `visibility: 'public'`. Reject missing visibility, unlisted, follower-only, direct, tombstones, quoted body text and nested reply-parent post bodies, even when the outer card is public. Non-public posts still appear through the normal authorized, in-memory Fedizen read. They are simply not persisted.
4. Home snapshots containing notifications cannot be saved to IndexedDB. Notifications still appear on the live Home read; this prevents disk storage from implicitly including private notification context.
5. Test the exact-owner query predicate and no-cross-account purge, privacy admission for all visibility states, and each UI mutation wiring. Real Chromium browser fixtures now carry explicit public visibility.

## Important performance trade-off

A mixed Home or For You page with even one non-public card is not persisted as a complete snapshot. This may reduce cache hit ratio considerably for some accounts. The alternative—silently dropping non-public cards while marking the first page complete—would corrupt pagination and feed content. We prefer an authenticated live fetch to any incomplete or privacy-unsafe disk page. The current browser cache is an **optimization**, not authoritative content storage.

## Unresolved release acceptance

- Exact-head TypeScript, test, real Chromium, Postgres and gateway CI; plus independent review and full desktop Safari/Firefox/iOS storage tests.
- Actual **consented** staging user A/B OAuth reconnect and blocked/muted/deleted/private content matrix. To pass, compare the correct visible content, not just HTTP status or page latency.
- External policy changes performed directly on Fedizen still lack an authoritative event/revision witness. The local callback revokes only changes Atlas learns about. While provider revisions are unavailable, a warm disk copy can become stale even when public. Apply the user's filters *again* on render and do not claim remote block/deletion freshness until checked.
- Fedizen-specific per-viewer moderation revision, deletion and audience checks before a 304/unchanged response; and cross-process owner read budget when Railway scales above one web replica.
- Preserve per-route REST + GraphQL request, 429 and Atlas local refusal counters under 0, 4, 12 pinned circles and cold/warm navigation. Use normal paced live requests, synthetic load for p95/p99.

**Release remains blocked.** Neither this nor any underlying PR has been deployed to Railway or had production Supabase migrations applied; the verified additive migration is staging-only. Never use live protected test grants on an unmerged PR workflow.

