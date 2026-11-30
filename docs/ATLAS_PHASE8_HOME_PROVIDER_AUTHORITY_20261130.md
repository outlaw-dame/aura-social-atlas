# Atlas Phase 8 — authoritative Home head reconciliation and revocation

**Date:** 2026-11-30. **Branch:** `security/home-provider-head-reconciliation-20261130` stacked on draft PR #342. **Status:** draft, not deployed or merged.

## Security gap

Phase 7 made a new Home reader network-first, but the *existing* Home live poll subsequently merged only newly arrived cards. A successfully refreshed Fedizen head could omit an already visible card following a direct Fedizen block, mute, delete, audience change, or follow graph change. The old client retained that card, its older-page cursors, native GraphQL Home, and provisional device feeds. A failed authorization during a live poll could also leave the old Home visible. The pending-new-posts pill could outlive a same-tab owner/consent change.

Mastodon's documented block/mute lists are paginated identity APIs, **not** a versioned account policy/content revision stream. Fedizen's currently deployed Bonfire compatibility layer does not expose Atlas's optional `viewerModeration` extension. This change does not invent a server-side revision token or claim to detect changes in posts older than the provider's latest first-page window.

## Design

1. `src/lib/home-provider-authority.ts` compares the **provider's current complete Home first page** with previous visible head plus pending cards. Find the *last shared post id* in provider order; any old visible post **before that anchor** absent from the provider page is an observed removal. No overlap, including a genuine 200 empty Home, also invalidates the old snapshot. Unverified older posts *after* the anchor are not incorrectly declared deleted.
2. An observed removal calls the existing `revokeOwnerDeviceFeeds` owner fence: synchronous epoch change, durable IndexedDB tombstone, cross-tab invalidation, canceled/removed Home + older-cursor + native Home/related owner feed queries. Pending new post previews are cleared before the clean next provider-bound Home fetch. **It never treats absence from the first page as proof the post is globally deleted.**
3. If the head has not lost a card, provider-matching visible post bodies are refreshed (content edits, visibility and counts) without inserting unseen new arrivals or changing the reader's current order. The new-post pill continues to hold arrivals under its prior behavior.
4. The Home latest response is discarded if the in-process owner/moderation epoch or original TanStack Query data object changed during its await. Account-switch race: an active-user ref additionally rejects results from a previously mounted owner.
5. A definitive owner denial (`expired`, `not-connected`, `needs-permission`) in Home latest triggers the same invalidation, **not** a silent return that leaves old cards visible. Transient 429/unavailable does not imply revocation and does not trigger an unbounded retry.
6. Home and Home latest use `freshProvider: true`; the live-hub Home read shares that **in-flight** key. The 3-second retained process GET cache must not act as a current moderation witness. This still consumes the existing Fedizen upstream budget; there is no added periodic block/mute endpoint poll.
7. A concurrent notifications **401** with Home timeline **200** is treated as expired for the entire grant: the server returns zero Home posts. Home Latest also treats notifications 401 as an owner denial. Transient notifications 503 can still leave a legitimate 200 Home page visible and reconcilable.
8. Pending Home preview data is explicitly keyed to owner ID and device cache epoch. `useSyncExternalStore` hides previews and author faces after a cross-tab clear, and live event delivery checks both the active owner and epoch.
9. A competing automatic TanStack Home first-page focus refetch is disabled. The visible Home component's existing current-head poll is the focus authority; otherwise a refetch could update the main page *before* drift reconciliation and leave cached older/native pages behind. Manual Retry uses the same owner-wide fence rather than a bare first-page-only refetch. Inactive tab indicator readers already use `enabled:false` and never fetch Home independently.
10. Successful Follow/Unfollow from Activity or a federated profile invalidates the **initiating owner's** full feed family, not a broad `['fedizen-home']` query prefix affecting other owners or only the first page. A late mutation finishing after an account switch cannot revoke the wrong user's feed. The scoped follow/Voices exclusion state remains owner-specific.

## Performance and privacy considerations

- **Steady-state provider request cadence is unchanged**: reconciliation uses the Home Latest call already scheduled while the reader is active. Disabling 3-second *retained* reuse can increase the number of actual provider requests when fetches are slightly staggered; concurrent calls still singleflight. The shared 54-per-minute REST budget remains a release prerequisite, and staging must measure requests, queue refusal, and perceived latency.
- Invalidating entire owner feed families is deliberately conservative after a **detected** removal/authorization failure and can cost a new first-page read, so it must not be performed on successful ordinary arrivals or transport errors. This is bounded by the existing visibility-aware Home scheduler.
- All owner identifiers and feed payloads remain private to owner-scoped queries; the cross-tab channel carries only invalidation metadata.
- Scanning the current visible head and at most one provider first page is O(n + m). It does not fetch arbitrary status IDs, enumerate accounts, crawl all older pages or schedule retries.
- **Important remaining limitation:** if Fedizen deletes, hides, or blocks an actor whose cards exist only beyond the first-page overlap boundary, this client cannot prove the change from a newest-page result. A fully authoritative provider policy/content revision, a provider-scoped invalidate push, or separate bounded reconciliation across reading windows is still necessary for complete coverage.
- A queued or streaming native page may still require a provider-side mutation/consent witness across replicas. This phase cannot substitute a grant revision for a content-policy revision.

## Verification

- Unit coverage: stable/insert-only heads, direct blocked/muted/deleted middle and first entries, no-overlap/empty source, old posts outside covered anchor, pending post removal, fresh edited card, unchanged reading order, immutable pure inputs.
- Source/contract coverage: exact in-flight epoch and original query identity; owner-denial invalidation; live event owner+epoch guard; 200 Home plus notifications 401; fresh-provider read coalescing; no new block/mute polling.
- Complete CI: Bun type-check and security suite, real Chromium IndexedDB tests, Atlas build, Device Lab, gateway tests and real PostgreSQL concurrency/restore.

## Release gate

1. Independent review of stacked draft PRs #336–#343, including the user-visible fail-closed behavior on provider gaps.
2. Protected, consenting two-account Fedizen acceptance on an isolated candidate deploy: direct Fedizen block/mute/delete/private; external sign-out; Home first page, older pages, waiting-pill, native GraphQL cards; 401/403 and 429/503; simultaneous tab signout, paused tab and renewed grant.
3. Baselines and candidate metrics: cold/warm first safe paint, total REST/GraphQL provider calls per minute, provider 429 vs Atlas local refusal, RPC latency, request coalescing, Home first-page reconciliation/eviction frequency, reading position under high arrival rate.
4. Browser tests: Chrome, Firefox, WebKit/iOS. Avoid claiming cross-replica coverage from single-process Playwright or PostgreSQL unit tests.
5. Do not merge until reviewed and accepted; both `ATLAS_FEDIZEN_SHARED_BUDGET` and `ATLAS_LOCAL_SYNC_MODE` remain off by default; staging Railway still runs `main` and one replica.

## Additional in-flight denial and pending-edit hardening

- A definitive owner authorization denial now takes precedence over an unrelated Home Query object update that happened during the network request. The denial is ignored only after the active Atlas owner or device-cache authorization epoch actually changes. This removes the query-reference race that could leave denied cards visible. A transient rate limit/outage still does not revoke a previously authorized page.
- A successful provider current-head check also refreshes matching **pending** ("N new posts") post bodies, not only the visible first page. This keeps external edits/visibility data current before the user reveals the waiting cards, without inserting other unseen posts.
- Unit coverage directly exercises denial generation matching, transport error handling, and waiting-card edit refresh. Exact-head CI must be repeated after these changes; the older success on `93407006...` cannot be reused as acceptance for the new commit.

- A further response-boundary correction gives the concurrent notifications 401 precedence over Home 429/503 in `getFedizenHomeLatest`. A temporary Home failure must never shadow definitive grant revocation on the other endpoint; regression coverage checks the order. The full first-page read already performs a combined error classification.

- **Pagination authorization hardening:** an older REST Home-page 401/403 now revokes the full owner feed family and device snapshots; the existing infinite-query error path alone used to retain previously rendered older pages. A late older-page response from a changed owner/device epoch is discarded. Transient older-page rate limits and outages preserve prior explicitly authorized content but never reauthorize a saved disk snapshot.

### Combined authorization and native display hardening

- Any 401 or 403 on **either** concurrent Home or notifications request now takes precedence over a transient error on the other. The 403 category is `needs-permission` rather than a generic outage. The initial response and ongoing Home Latest both return zero posts for definitive denial.
- REST Home's native-read capability is withheld after **any** provider read error; native rendering and cached native continuation are additionally gated on `!rest.error`, so old GraphQL cards cannot become a fallback when the latest REST authorization is unavailable. Desktop/mobile UI offers reconnection on `needs-permission`.
- Combined-status and native-presentation regressions exercise 401/403 priority over 429/503 and verify old native pages cannot leak through failed REST authority. This is a conservative availability tradeoff; permission-specific 403s require reconnect rather than stale feed re-use.

### Native detail render-time authorization scope

- Hydrated native details are partitioned by Atlas owner, OAuth grant generation, durable device fence and in-process invalidation epoch, and the native detail query cache uses that same scope. An earlier owner/grant's detail body is **not selectable during render**, before React effects run, even if both cards reuse the same statusRef.
- A disconnected native detail endpoint revokes the owner feed; optional native feature/permission denial disables native presentation via the existing scoped readiness reconciler, preserving legitimate REST Home without repeated retry/reconnection storms. A transient transport failure does neither. The detail response carries its scope, and late query results cannot be merged into another scope. Regression tests cover all four scope dimensions.

### Avoid speculative media fetches before local moderation

- Home's live polling and event handlers no longer pre-request images or avatars for **every** unfiltered incoming post. The user's local hidden/blocked content must not cause unnecessary third-party image requests solely because it arrived in the current-provider response. Normal visible-card and preview image loading remains, under the existing UI filter/presentation layer.
- This removes short-lived `new Image()` allocations and avoidable network work on hidden posts. Cold/warm image load effects must still be measured on the staging candidate.

### Direct status read freshness

- Removed the process-local 30-second individual-status body cache. It could return a previously public/authorized status after an external delete, block or audience change. All direct authenticated status reads now hit the current Fedizen provider, except **identical reads already in flight** (singleflight coalescing). Even an explicit `freshProvider` status read previously hit that old status cache; this is corrected.
- This deliberately increases possible upstream reads of individual status IDs. The request is admitted through the existing per-account and shared REST budget, with no unbounded retries or hidden background polling. Measure direct-status counts/p95/429 in candidate staging before wider rollout. Until Fedizen exposes complete per-status validity revisions, retaining response bodies cannot be a safe general cache strategy.
