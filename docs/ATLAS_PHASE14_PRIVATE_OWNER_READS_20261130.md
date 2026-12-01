# Atlas Phase 14 — owner-grant publication fences and release handoff

**Branch:** `security/private-activity-foryou-owner-batches-20261130`  
**Stack:** draft #350 → draft #349 → #348 → #347 → #346 → #345 → earlier cache/security phases  
**Date:** November 30, 2026 (US Eastern; CI/review can complete in UTC December 1)  
**Release state:** DRAFT, NOT MERGED, NOT DEPLOYED; authorization flags remain OFF; full #325/#344 gates OPEN.

## Architecture and intended ownership

Atlas is a Bonfire client. Fedizen/Bonfire owns account, delegated OAuth, moderation, content and visibility. The Atlas app server (TanStack Start on Railway Node/Nitro) owns its own session, browser cache, response publication and outbound pacing. The separate Fedify gateway is **public discovery only**; never place Bonfire social authority, feed-wide revision or delegated OAuth in its Postgres. The new publication checks reuse the Phase 10 service-role-only PostgreSQL grant witness. Do not introduce another account-authority database or store bearer tokens in a UI, revision or log.

## What Phase 14 changes

| REST family | Boundary and guarantees |
| --- | --- |
| Grouped Activity | Owner-grant preflight and durable postflight covering notifications, self identity and remote avatar enrichment, no older cached body on denial; no automatic React Query retries on 429 |
| For You first and older pages | One grant witness per full aggregation batch, including Home, followed tags, bounded group candidates and enrichment; a concurrent 401/403 from any Home/tag component denies the whole result; older Home/tag pages request current provider |
| Follow requests and person lists | Owner-bound, bodyless negative authorization; viewer-specific requests, blocks and muted accounts no longer publish under a withdrawn grant |
| Circles/membership/audiences | Entire Circle list and bounded membership/relationship/GraphQL fallback response fenced; 401/403 on relationships denies the completed list; incomplete block exclusion must not publish filtered mute list |
| Tag feeds, followed tags, liked posts, search and reactors | One batch pre/postflight; exact and related searches cannot hide a 401/403 in another parallel result; tag pagination provider-fresh |
| Editable own post source | Read/write-scope connection before source GET and current grant witness after it; no unverified editor text |
| Browser cache | Owner-scoped invalidation includes these readers, older cursors and other private representations. A late network answer with an obsolete device-cache epoch **throws before returning private bodies**. A refused owner source invalidates all cached private representations once without refetch loops. |

The helper `witnessedPrivateRead` uses `authorizedOwnerReadBatch`, whose SQL owner/grant check is one preflight and one postflight per *batch*, not one per post/status. Provider 401/403 remains a bodyless negative decision; uncertain DB grant is `authorization-unverified`, ordinary transient transport failures remain `unavailable`. A content mutation may supersede one read without meaning the OAuth grant was revoked.

The **source-specific refusal latch** has a bounded 64-source key set per owner/QueryClient with a saturated fail-conservative state. Unrelated successful query results do not unlock a denied source. A fresh response from the *same* source releases its latch, while rate limiting or timeout does not. The first refusal purges owner caches and bumps the device generation synchronously; further refusals in that generation do not start recursive reset/refetch loops. New OAuth/cache generation is handled separately.

## Verification — never conflate code, synthetic CI and live certification

- Gate A: exact latest SHA must pass Atlas `bunx tsc --noEmit`, `bun test tests`/security boundary tests, Chromium IndexedDB upgrade/cross-context tests, Atlas build, Device Lab sample and build, gateway/PostgreSQL tests, and CodeQL. Earlier SHA success is not latest-head success.
- Gate B: independent reviewer must inspect the **latest** Phase 14 diff and all open P0/P1 threads, particularly owner/source key stability, mixed successful/denied mounted QueryObservers, 429, pagination cursor preservation, malformed partial provider data, browser repaints, cross-owner state, and stale epoch queries.
- Gate C: operator applies `supabase/migrations/20261130183000_fedizen_owner_grant_witness.sql` **only to the intended isolated environment** following verified PostgreSQL ACL and rollback rehearsal. Existing `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified` remains **OFF** until migration, real two-account grants and two real app replicas are proven.
- Gate D: deploy reviewed candidate only into a dedicated protected staging/canary with two independent Railway app replicas. **Current** `atlas-web-staging` runs main `c9d755614d318b880cd1f3378ec77e4fc17e513e` on **one replica** as verified November 30; it does not exercise this stack. Do not repoint current single-replica staging or copy its OAuth credentials without explicit change plan.
- Gate E: two consenting disposable Fedizen accounts; test connection, disconnect with failed/slow Fedizen `/oauth/revoke`, grant rotation, 401/403 while concurrent 200/429, 503/DB timeout and restart on different app replicas; ensure no stale private body, avatar, notification, search result, source or old For You page renders. Include browser tab suspend/resume, Chromium, Firefox, WebKit/iOS, explicit cache inspection and exact SHA evidence.
- Gate F: measure p50/p95 first safe content, SQL/RPC per batch, origin REST/GraphQL request counts, 429/Retry-After, local refusals, CPU/RSS, cross-process stale sends and cost. Use paired baseline/candidate normal navigation and bounded synthetic stress; no unauthorized load on Fedizen or private body/token logs.

### Mandatory external dependencies

**#325:** the current SQL preflight/postflight closes many old-token cross-worker windows, but a revoke can still commit *after the final SQL check and before HTTP response delivery*. Do not declare a linearizable disconnect/content send contract without a distributed read lease or other provably complete fencing strategy and two-real-replica fault tests. Remaining owner-only GET/write/stream and background paths require audit. A failed staging test is release blocking, not grounds for disabling the fence.

**#344:** Phase 11's provider-window validation adapter is strict and OFF; Fedizen/Bonfire must first implement a durable **provider-owned** revision covering older windows, external actor deletes/edits, audience and visibility changes, blocks/mutes/keywords, follows, circles, membership and ingest races. A first-page digest, OAuth grant generation, policy-only revision, REST cursor or 45-second poll cannot certify old content. The Atlas repo does **not** contain the Fedizen provider/flavor implementation. Do not invent that source or claim deployment.

## Safe implementation rules

Keep server-only auth and raw bearer out of client bundle, never trust expectedAtlasUserId as a database selector, avoid connection-store timeouts returning retained bodies, avoid per-post SQL, bound all fanout/scans/timeouts, cap and isolate caches by owner/generation, never retry non-idempotent mutations, honor provider Retry-After and reserved moderation budget, use fixed route validation and fail-closed malformed GraphQL. Add deterministic cross-owner, DB outage, token rotation, superseded epoch and concurrency tests for any newly touched private path. Do not merge upstream stack PRs as a bulk change without ancestry, changed-file and exact-head re-verification.

**Authoritative tracking:** issues [#325](https://github.com/outlaw-dame/aura-social-atlas/issues/325) and [#344](https://github.com/outlaw-dame/aura-social-atlas/issues/344), drafts #345–#350; source contract `docs/FEDIZEN_VIEWER_FEED_REVISION_CONTRACT.md`, `AGENTS.md` and `docs/ATLAS_RUNTIME_OWNERSHIP.md`. Do not use this handoff document as proof of acceptance.
