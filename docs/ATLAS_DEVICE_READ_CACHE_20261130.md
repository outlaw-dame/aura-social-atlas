# Atlas queryable device feed cache — release gate (2026-11-30)

## Runtime authority, scope, and rationale
Atlas remains a Bonfire/Fedizen client, and Fedizen remains authoritative for posts, grants, moderation, and visibility. This change introduces an optional, queryable **browser display cache** only for the first page of For You and Local. It does not add a social backend or use the Fedify gateway.

Atlas had siloed localStorage feed JSON alongside TanStack Query and separate IndexedDB semantic storage. On reload, old copies could not be indexed by post ID and a new feed read could consume Fedizen's shared API budget. This slice can avoid one upstream first-page load per feed within its 60-second freshness window, rather than attempting to increase Fedizen's 60/min API allowance.

## Data model and integration
- Source: src/lib/device-feed-cache.ts. IndexedDB atlas-read-cache v1 has feeds keyed by [Atlas uid, feed] and posts keyed by [Atlas uid, Fedizen status ID]. Post indexes support by-user deletion and by-user-age eviction. Indexed posts are for future *placeholders only*, not authorization to display or act on a private item.
- Only complete, non-error, non-kept first pages are stored. For You with any missing data sections is **not** stored. Existing size ceilings: 600 KB For You, 400 KB Local, 35 KB per indexed post, at most 60 indexed candidates per page and 180 indexed posts per user. The snapshot is saved with its real server read timestamp.
- src/components/social/useFeeds.ts waits for the current authenticated Atlas server's Fedizen status/handle before IndexedDB hydration and refuses a stored snapshot with a different Fedizen identity. Both feeds preserve TanStack Query dataUpdatedAt, so restoring a snapshot does not restart its freshness clock. The in-memory answer wins if newer. Six-hour stored-copy lifetime is separate from 60-second freshness.
- Unscoped old For You/Local localStorage snapshots are discarded, not reused across reconnections. Home's existing instant-open localStorage snapshot and live checks are unchanged. Do not blindly move UI preferences, DM, credentials, or moderation decisions into the new store.
- src/components/social/AuthState.tsx and useFedizen.ts invalidate the per-user cache generation synchronously on account switch, sign-out, or explicit Fedizen disconnect; indexed records then delete per account. Pending old generation reads/writes cannot repopulate a cleared account. IndexedDB failure yields the normal authoritative read, not an artificial cache success.
- Authenticated server status is an Atlas grant-state lookup, not a new Fedizen REST call; it is shared in TanStack Query per current Atlas account.

## Complementary upstream request reduction: passive feed tabs
Previously, the feed-tab indicator controller eagerly loaded For You (including joined-group/tag requests), the public Local timeline, article previews and every pinned Circle when opening Feeds, even when viewing Following. This could consume multiple Fedizen REST/GraphQL requests solely to compute new-post badge dots. The controller now uses disabled TanStack Query observers for Following, For You, Local, Articles and pinned Circles; the corresponding visible view owns fetching. A feed never opened may therefore have no badge until its first real load; this is a deliberate accuracy/performance tradeoff rather than inventing unread counts.

The passive-observer source regression is in tests/feed-tab-budget.test.ts. Staging should compare Feeds startup network waterfalls before and after this change with 0, 4 and 12 pinned Circles. Confirm no extra For You/group walk runs while Following is selected, and switching to any Circle still fetches its content once.

## Functional and performance acceptance (not yet certified)
1. With consenting staging accounts A/B, cold load, then reload at 10s and 70s. At 10s a healthy saved For You/Local result should not make the initial Fedizen read; at 70s it must revalidate. Test partial For You, invalid response, stale time, and 429.
2. Browser smoke tests (Chrome, Safari/iOS and Firefox): post-ID lookup, per-account isolation and purge, storage disabled/private mode/quota, stalled upgrades, eviction, no endless hydration, no cross-tab restoration after sign-out, and no late writes.
3. Switch A to B and reconnect A under a different Fedizen handle; verify none of the former identity's content appears. Explicitly test same-handle replacement/revocation as a remaining security gate: this slice has a **handle** scope, not an independent persistent grant-generation witness.
4. Re-run blocks, mutes, deletions, semantic filters and follow/unfollow interactions on restored pages. A cached post is never proof of current visibility; all moderation and sensitive data reads remain authoritative.
5. Verify older-page cursor UX; a kept first page currently waits for revalidation before continuing pagination. This follows the prior kept-feed contract but may affect early scrolling.
6. Measure controlled staging per-screen Fedizen REST/GraphQL calls, server 429s, cold/warm p50/p95/p99, IndexedDB open/serialization latency and storage bytes. Do not claim 429 reduction from synthetic tests alone.

## Remaining work and deliberate boundaries
This PR replaces two legacy feed snapshots, **not a dozen unrelated browser stores**. Home, view preferences, reading positions, semantic index, messages, and moderation-related stores must be evaluated separately for ownership, privacy and usefulness. The new post index is queryable but not yet used by thread hydration. Atlas does not yet send cache validators/delta tokens to its server; any future conditional response must still check current grant, permission and moderation. Cross-replica admission and grant fencing are also not solved by a browser database. Existing 54/min process-local REST budget and separate GraphQL budget remain unchanged.

Merge gate: exact-head unit, TypeScript, Device Lab, build, code/security review and signed-in staging acceptance. Source branch perf/indexed-device-feed-cache-20261130 from main c9d755614d318b880cd1f3378ec77e4fc17e513e. Do not merge/deploy based solely on unit tests. Related PRs #327, #328, #329, #331, #333-#335 and performance gate #317.
