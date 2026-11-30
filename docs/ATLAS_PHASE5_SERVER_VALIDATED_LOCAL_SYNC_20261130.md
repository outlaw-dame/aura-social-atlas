# Atlas Phase 5 — server-validated conditional Local synchronization

2026-11-30 · draft candidate stacked on #339 → #338 → #337 → #336 · NOT merged or deployed

## What this actually does

The browser may submit a 64-character lowercase SHA-256 digest for a previously authenticated, **complete public-only** first page of its Local timeline, alongside the opaque current Fedizen OAuth grant generation. Atlas never treats that digest as authorization. The normal `getFedizenLocal` server function:

1. Authenticates the Atlas owner from the server session and enforces the expected Atlas user.
2. Reads the current connection and, in verified mode only, reads the fresh grant version and server-only bearer fingerprint **directly from Supabase**, not the 15-second connection cache.
3. Executes the **same full provider-authorized Fedizen Local read** as a normal request, under its existing circuit breaker, per-user concurrency limits and upstream rate budget.
4. Rejects errors, empty/partial pages, unknown/non-public visibility, private nested reply/quote content and oversized/unserializable data from conditional eligibility.
5. Independently hashes the newly obtained full normalized `posts` and `next` with versioned `atlas-local-page-v1` SHA-256 (WebCrypto). No client content or token is accepted as truth.
6. Reads the current grant row **again**. A changed version, retired bearer, different current bearer or DB failure forces the ordinary full response.
7. Only if the fresh page's hash equals the browser proposal, and both authorization witnesses agree, returns a typed `{ posts: [], unchanged: true }` response. Otherwise returns the full provider page.
8. The client can accept that acknowledgment only when it still has the EXACT same TanStack query object and its mutation/sign-out epoch has not changed. It rehashes the saved page at receipt time, removes the local `kept` marker and returns it to ordinary React Query; the existing device cache writer is then allowed to persist this newly server-validated answer.

**Opt-in:** the server uses `ATLAS_LOCAL_SYNC_MODE=verified`; default is OFF. The fresh authenticated device-cache status tells the browser whether to offer a proposal. The disabled path keeps the old behavior and does not add digest work or new Supabase grant reads.

The response is **not** a literal HTTP 304. We use an explicit typed server-function envelope to avoid browser/proxy caches treating per-owner pages as shared HTTP cache objects. RFC 9110's underlying principle applies: preconditions are evaluated only AFTER ordinary authorization and current representation checks. The provider request is NOT skipped. This stage saves duplicate **Atlas→device payload bytes**, not outbound Fedizen request quota.

## Accepted boundaries and non-goals

- Local only, FIRST page only. No For You/Following, native Bonfire GraphQL, pagination or Spotlight conditional reuse yet; those need separate provider-specific freshness and moderation semantics.
- Only public snapshots persisted. Signed-in Local can still display private, unlisted or deleted/update-uncertain content through its normal authorized network read; it is never persistently hashed/reused in this protocol.
- A remote block/mute/delete made directly on Fedizen may be missing from Bonfire's returned Local page. Content hash equality does not prove independently current moderation policy or a provider revision. Existing per-viewer moderation and semantic filters still apply on render, but complete remote revision guarantees remain a release gate.
- The conditional verifier adds two fresh Supabase grant row reads on a candidate hit and one SHA-256 over the post page. Rejecting a candidate returns the already-fetched full response, without a second Fedizen read. Measure this overhead before enabling.
- No tokens, bearer hashes, private bodies or user identifiers are logged/transmitted as a candidate; only digest and random per-owner grant UUID. No 304, no global public CDN caching.

## Acceptance gates

- TypeScript, all unit/security tests, actual Chromium WebCrypto/IndexedDB checks, production builds/Device Lab, gateway and Postgres migration tests.
- Independent security review with two-account identical-feed/different-grant, same-handle regrant and in-flight sign-out/mute/delete test.
- Controlled staging canary with `ATLAS_LOCAL_SYNC_MODE=verified` on one replica only after normal account/privacy acceptance; retain default OFF otherwise.
- Measure candidate/success/miss ratio, server hash latency, Supabase grant checks, serialized payload bytes, first-safe-content latency and Fedizen request/429/local-refusal totals. Disable feature on regression. No unbounded polling or retry.
- At least Chrome/Firefox/WebKit/iOS real storage acceptance, including offline/quota/blocked IDB upgrades and suspended-tab writes.

## Additional production-critical work outside this PR

- Cross-process **shared** Fedizen REST and GraphQL budgets before scaling Railway beyond 1 web process, including signed-out discovery and background workers, with atomic bounded reservation, server-side clock and 429 cooldown propagation.
- Provider-authoritative moderation, deletion and audience revisions for Home/For You/Spotlight before any broader no-body response or skipping upstream reads.
- No merge of stacked draft PRs until review and staging acceptance prove new paths cannot expose previously blocked/private content.
