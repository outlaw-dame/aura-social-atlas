# P0 #344 — contain uncertified personalized feed cache reuse

**Date:** November 30, 2026 Eastern · **Branch:** `security/uncertified-older-feed-cache-20261130` · **Status:** candidate; requires CI, independent review and staged performance/security acceptance.

## Verified limitation

The **connected Fedizen provider** has not supplied or proven a durable owner-authorized revision for every Home feed window, including old cursors, remote author edits/deletes, visibility and audience changes, owner blocks/mutes, follows, circles/membership and imported federated activity. A digest of the newest 20 posts, an OAuth-generation witness, a Mastodon `max_id`, a UI tab-resume event or an elapsed TTL **cannot** certify an older cached post. See [complete provider contract](FEDIZEN_VIEWER_FEED_REVISION_CONTRACT.md) and [#344](https://github.com/outlaw-dame/aura-social-atlas/issues/344).

## Immediate Atlas containment implemented here

1. **Stop optimistic disk replay for personalized Home, For You and Local.** The live React hooks no longer use the previous six-hour `localStorage` snapshot as `initialData` and no longer write these personalized feed bodies back to disk. Existing legacy device snapshots are deleted after the account mounts, before future sessions can reuse them. This does not affect public Articles, public discovery, user settings or harmless reading position IDs. The dormant serialization utilities remain in the repo only for a separately reviewed revision-certifying future migration.
2. **Stop the unverified 30-minute server-kept Home fallback.** A missing/failed provider Home GET returns **no posts** rather than replaying a successful response from before an external deletion/block; provider 401/403 from notifications also denies mixed Home+notification bodies. The application must show loading/unavailable state rather than pretend a past owner-visible body is current.
3. **Fresh Home read on entry.** Each newly requested first Home page and its accompanying notification head use Fedizen's `freshProvider:true` transport (which still uses the existing centralized rate budget). This bypasses Atlas's local process microcache for the opening read; no per-status individual GET or cross-account sweep is added.
4. **Fresh older Home GET on demand.** `getFedizenHomePage` bypasses the per-owner process GET cache and uses Fedizen's current authenticated cursor path and a bounded enrichment step. An error/429/401/403 never becomes a successful empty page.
5. **No reuse of older personalized query pages between visits.** `useOlderPages` uses React `useId` to key each mounted reader separately, `gcTime:0` and `staleTime:0`, with retry disabled. This contains older Home, For You, Local, tag and circle list pages; it does **not** prefetch an entire history or assert content correctness between two current-authorized reads.
6. **Native/Home cross-transport denial.** A REST Home authorization refusal or unavailability must not be silently bypassed by an older cached native GraphQL snapshot. `shouldRequestNativeBonfireHome`, `mergeNativeBonfirePages` and `selectBonfireHome` all withhold native Home while REST advertises an error; regression covers both `expired` and `unavailable` even when the native response previously said `available`. This is a conservative cross-source denial, not a provider revision.
7. **Cleanup and regression.** Tests assert stale disk hydration is removed from actual rendered hooks, provider refresh flags and bodyless error paths, native fallback suppression, and older cursor/pagination error boundaries. Existing private query cache/auth revoke tests continue in CI.

### Explicit tradeoffs

- Returning to Home or switching feed views may require another provider HEAD/page read instead of reopening a six-hour-old snapshot. Higher latency and request counts are expected; measure this under the actual **Fedizen shared budget** before wider release, especially the instance's 60 requests/minute limit. Keep one provider request per **page**, not per post, and do not retry 429 without respecting Retry-After.
- No provider authorization system can guarantee real-time invalidation of posts **already visible on an active page** without a complete revision/notification mechanism. This containment is an improvement to replay on re-entry, **not** certification for older pages still on screen, stale React Query data held by other observers, native GraphQL/streamed bodies, external policy changes between the provider read and paint, or unrelated For You sources. #344 remains P0 OPEN.
- Missing provider revisions must not be replaced by periodic first-page polling or an Atlas-owned shadow policy DB; both fail coverage. Future provider support may permit safe cached-window reuse using a provider-bound complete unchanged attestation. Do not enable that on a timestamp, a cursor, an arbitrary client-supplied revision or incomplete GraphQL result.

## Provider responsibility — actual completion gate

Fedizen/Bonfire operator must identify the exact deployed Bonfire flavor image/schema and implement a **transactionally complete**, owner-bound, indexed feed-wide or per-window revision. Mutations that change any previously visible window — remote ActivityPub Delete/Update, boundary/audience changes, user/block/instance policies, native keyword rules, follows/circles/group memberships, event delivery/reorder and local edit/deletes — must advance or invalidate the scope. Missing events or uncertain index state must result in `INCOMPLETE` / `DENIED`, never `CURRENT`. Enforce the owner via the provider's validated OAuth bearer and do not accept arbitrary owner IDs in requests. Guarantee cross-worker ordered durability and bounded read/write work.

[PR #347](https://github.com/outlaw-dame/aura-social-atlas/pull/347) contains an **unmerged, OFF-by-default** Atlas validator for the proposed provider response. It has no released backend to talk to; do **not** merge the stacked Phase 10–14 security branch just to expose it. After a provider-maintained revision is proven in a protected canary, independently review/extract that client validator, bind it to owner+grant and stored window, and test cross-tab/cross-worker invalidation before enabling disk caching.

## Required acceptance, not yet proved

Exact-head TypeScript/security/unit/browser CI, both desktop and mobile feed behavior, two consenting Fedizen owners, edits/deletes/blocks/audience changes made **outside Atlas**, navigation and resumed tabs, real two-replica server transport, old page revocation under provider 429/503, and paired p50/p95 page latency/origin request-rate CPU/RSS measurements. No production flag, schema migration or provider change is part of this PR.

**Remaining P0:** #344 (provider revision), #325 (durable grant revocation/delivery), #239 (complete native moderation); none is considered solved by reducing stale reuse.
