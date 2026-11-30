# Atlas browser read cache — Phase 2, Home and cross-tab invalidation

Status: **stacked draft PR #337 on PR #336**, not merged or deployed. Runtime: Atlas TanStack Start client, Railway Node staging. Social authority: Fedizen/Bonfire. Separate Fedify discovery gateway remains unchanged.

## Why this phase exists

PR #336 creates a bounded queryable IndexedDB store for For You/Local and stops inactive feed tabs from issuing reads. Previously Home saved an unscoped JSON blob in localStorage; a reload could display old Fedizen identity data while a separate current-connection check ran. Also, a suspended tab could miss an account switch and later write old content back into the shared browser database.

This phase removes the unscoped Home restore path, reuses the shared browser database, and makes cache invalidation cross-tab and durable. It does **not** assert Fedizen remote authorization from a browser snapshot.

## Data and security model

- IndexedDB atlas-read-cache schema v2 adds Home to the feeds store, retaining a six-hour maximum saved copy and 1.5 MB Home byte cap. User and Fedizen account handle must match, with complete data only. The first 60 seconds are a browser freshness policy for For You/Local; Home retains its live 30-second-to-5-minute newest-post check. Home's former localStorage snapshot is discarded and cannot be rehydrated without a current server identity check.
- The new fences store records a per-Atlas-user deletion generation (`clearedAt`) **inside the same transaction** that deletes their feed and indexed-post records. Authenticated hydration reads this generation; every later write must present its exact value and is rejected if any other tab cleared the account, even if an old tab changed its React Query timestamp after the clear. Reads also enforce the saved timestamp against the durable fence. This survives page restarts and is separate from the process-local epoch. Old tombstones expire only after the maximum saved-page lifetime plus a one-hour margin.
- The shared useDeviceFeedReady hook asks the authenticated Atlas application server for the currently linked Fedizen handle **before** reading any saved feed. A changed verified identity cancels and removes account-bound TanStack Query data. Status failure never hydrates the disk copy; the ordinary authenticated fetch is still available. Home refuses to display an in-memory Home for the wrong handle.
- BroadcastChannel sends an invalidation notice, not a feed, token or OAuth credential. A localStorage storage-event fallback handles unavailable channels. The receiving tab cancels/removes owner queries and invalidates its IndexedDB epoch, then durably clears the store. Notices are versioned, validated as owner UUIDs and deduplicated. **Late invalidations remain valid:** a tab resuming after suspension must not ignore an old sign-out notice. On focus/visibility restoration, Atlas compares the current IndexedDB owner fence against its verified baseline; a mismatch clears owner data even if neither broadcast was received.
- Disconnect deletes *all* owner-scoped TanStack Query data, including Local, notifications, groups, profiles and native GraphQL reads, rather than an incomplete fixed list. Native Home cards cannot surface without a currently eligible Home.
- All writes are best-effort. Broken/blocked IndexedDB, private mode, quota exhaustion and version-upgrade contention must not prevent ordinary signed-in server reads or sign-out. IndexedDB onversionchange closes connections so newer pages can upgrade.

## Performance expectations (not measurements)

For users returning within the existing freshness window, Home, For You and Local can show recent snapshots after a single authenticated Atlas grant-state check instead of repeating a complete first-page Fedizen fetch. The grant-state check is against Atlas's storage, not a Fedizen REST request. Home continues its own background freshness checks; we are not replacing real-time updates with a long-lived stale view. PR #336's passive feed-tab controller avoids hidden requests for For You and all pinned Circles while another feed is selected.

A warm-cache hit does **not** demonstrate a reduction in upstream 429s until controlled staging counts actual Fedizen REST/GraphQL requests. The 54/min REST and separate GraphQL budgets remain process-local.

## Test and deployment gate

1. Run exact-head full Atlas CI: TypeScript, all contract/unit/security tests, application production build, Device Lab check and Device Lab bundle, plus gateway tests. Review and resolve any failures. Do not merge based on a superseded head.
2. Test IndexedDB v1 to v2 upgrades with 2 tabs open; test versionchange, blocked upgrade, private mode and quota failure. Confirm fallback reads when storage is unavailable.
3. Two consenting accounts A/B: sign out of A while A has pending/queued feed writes; switch to B; reconnect A to a *different* Fedizen handle and to the same handle under a renewed grant. Confirm no stale Home, For You, Local, native cards or thread appears before current authorization is proven.
4. Open two tabs, stop one in DevTools, revoke connection in the other, then resume the first. Verify both BroadcastChannel and storage fallback, as well as database tombstone after missed notification. Run an old delayed write after deletion and verify no resurrection.
5. Verify blocks, mutes, instance and semantic filtering, edits/deletes, visibility changes, Home newest-post/live updates, older-page cursor recovery, offline labels and reconnection errors. Never accept stale moderation or visibility as authoritative.
6. Measure per-route REST/GraphQL calls and 429s with 0/4/12 pinned Circles, cold and warm p50/p95/p99 and device byte limits. Do not infer per-process savings across multiple Railway replicas.

## Explicitly not completed here

- No server-trusted conditional ETag/304/delta protocol. A browser-provided hash is not an authorization witness; an Atlas server must independently validate the **current** Fedizen grant, server-side audience/moderation decisions, origin revision and deletion before returning 'not modified'. The current server does not have a durable, owner-scoped canonical revision ledger for all these resources. Implementing a naive response would risk privacy and stale blocked posts.
- No long-lived cross-device revocation broadcast, no horizontally shared Fedizen read budget, and no guarantee of browser persistence across WebKit eviction or low-storage conditions.
- No cross-feed thread hydration using the indexed post lookup; that lookup is for future *placeholders*, never a substitute for a server-authorized thread context. No messages, draft secrets, moderation decisions or raw OAuth tokens are written to this IndexedDB store.

Files: src/lib/device-feed-cache.ts, src/lib/device-cache-signals.ts, src/components/social/useDeviceFeedCache.ts, useFedizen.ts, useFeeds.ts, AuthState.tsx, and the new/updated tests. Branch: perf/device-cache-phase2-home-invalidation-20261130. Base: perf/indexed-device-feed-cache-20261130 (PR #336).

Reference browser standards: W3C IndexedDB 3.0 and MDN IndexedDB/BroadcastChannel API guidance. The app deliberately falls back to network reads on blocked upgrades.
