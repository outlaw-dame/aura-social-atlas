# Atlas release-stack Codex review and remediation ledger

_Date: 2026-11-30. Scope: Atlas Bonfire/Fedizen client, not an independent Fediverse authority._
_Reviewers: GitHub Codex bot provided findings on the draft stacked PRs; **no independent security APPROVAL and no protected two-account candidate acceptance exists**. Do not merge, deploy, or enable cache rollout on this ledger alone._

## Branch lineage

`main` ← #336 ← #337 ← #338 ← #339 ← #340 ← #341 ← #342 ← #343 ← #345.

**All are drafts and unmerged**. The approved release base must be checked again immediately before any merge; CI conclusions belong only to their own exact commit. The latest candidate lives in
[PR #345](https://github.com/outlaw-dame/aura-social-atlas/pull/345), on top of [#343](https://github.com/outlaw-dame/aura-social-atlas/pull/343). Remediation on this leaf branch does **not** retroactively change or resolve review threads on the underlying PRs. Do not merge parents individually and call the stack remediated.

## Reviewer findings and candidate disposition

| Source | Severity | Finding | Candidate remediation / evidence | Status |
|---|---|---|---|---|
| [#336](https://github.com/outlaw-dame/aura-social-atlas/pull/336) | P2 | Local temporarily mounts public fallback during cache hydration | Current `useLocalFeed` returns loading while `device.ready` is false; do not mount public fallback on unresolved owner status | Inspect final behavior in browser; review thread open |
| #336 | P2 | IndexedDB may hang forever, blocking first feed or sign-out | Deadline for open/transactions; late connections closed, late transactions aborted; `tests/device-feed-cache.test.ts`, Chromium/Firefox/WebKit tests | Patched on #345; exact-head verification/review required |
| [#337](https://github.com/outlaw-dame/aura-social-atlas/pull/337) | P2 | TanStack structural sharing breaks exact successful response cache-write witness | Disable structural sharing *only* for Home/For You/Local first-page authority query, preserve other query sharing | Patched on #345, staging perf measurement needed |
| #337 | P2 | Terminal Home error leaves permanent spinner | Home loading excludes `q.isError`; analogous For You/Local settled failure gates checked | Patched on #345; verify error UI |
| [#338](https://github.com/outlaw-dame/aura-social-atlas/pull/338) | P1 | Device cache status request did not bind initiating Atlas uid | `expectedAtlasUserId` validator plus `assertFedizenSessionIntent` on server and uid passed by hydration hook, contract tests | Patched on #345; review open |
| #338 | P2 | PostgREST `PGRST204` optional-column migration fallback omitted | Strictly recognize `PGRST204` and `42703` for optional connection columns and OAuth app scopes; reject unrelated schema/permission errors, pure tests | Patched on #345; review open |
| [#339](https://github.com/outlaw-dame/aura-social-atlas/pull/339) | P2 | Removing mounted Saved/Circle/Tag queries leaves old observer data and prevents invalidation | Owner-wide fence resets active queries and removes inactive ones; actual `QueryObserver` regression in `tests/device-cache-policy.test.ts` | Patched on #345; network acceptance required |
| [#340](https://github.com/outlaw-dame/aura-social-atlas/pull/340) | — | Automated review requested; no submitted findings at the initial review checkpoint | No claim of independent approval | Pending |
| [#341](https://github.com/outlaw-dame/aura-social-atlas/pull/341) | P2 | Public group GraphQL and OAuth verify credentials bypass shared REST/GraphQL admissions | Each public group query and fresh token verification claims local and shared budget before dispatch; 429 propagated by pool, one attempt only; bounded JSON | Patched on #345; measure global admissions, multi-process needed |
| [#342](https://github.com/outlaw-dame/aura-social-atlas/pull/342) | P2 | Focus refresh overwrites Home reading position and new-post pill | Downstream #343 disabled unconditional Home focus refetch and performs owner-fenced timeline head reconciliation; verify in candidate browser | Downstream mitigation; review open |
| [#343](https://github.com/outlaw-dame/aura-social-atlas/pull/343) | P1 | Native Home mode disables REST focus authority and ignores native disconnected statuses | Native poll checks owner+epoch, disconnect revokes owner feeds; native-only failure blanks stale fallback pending REST, bounded fresh REST check on native tab return | Patched on #345; live acceptance required |
| [#345](https://github.com/outlaw-dame/aura-social-atlas/pull/345) | P1 | Changed successful thread response momentarily unmounts conversation, destroying scroll/expansion | Render-time `selectThreadFrame` synchronously reconciles fresh authorized success, but fails closed on error/owner/epoch; pure and TanStack regressions | Patched; re-review exact updated head |

Additional self-review identified process-retained 60-second public-origin reply bodies and 15-minute private conversation replay: both have been removed, with bounded in-flight singleflight instead. Deleted reply tombstones remove old author identity, profile links, media, and nested parent post bodies.

## Mandatory final acceptance (not fulfilled by green source tests)

1. **Exact-head CI:** TypeScript, security suite, full Atlas/Device Lab builds, Chromium IndexedDB, Firefox/WebKit synthetic cache acceptance, gateway PostgreSQL/concurrency/restore, REST observation, and CodeQL extended scan. Record exact SHA and each run conclusion *after* last patch.
2. **Independent final review:** ask for re-review of changed files on the exact latest leaf/head and all unresolved parent threads. Codex comments are findings, not an approval. A qualified second reviewer must sign off cross-account grant handling, moderation and detached owner query behaviors.
3. **Consented protected two-account Fedizen:** different user grants and policy settings; test Home/native/older/status/conversations/origin, direct provider block/mute/delete/audience change, stale bearer, sign-out/reconnect, pause/resume, and cross-tab. Never expose test secrets to pull_request jobs.
4. **Cross-process/staging:** independently launched candidate replicas using the same verified shared PostgreSQL admission, captured distributed grant/revocation behavior, injected 429/503/restarts, and fail-closed outage. Existing staging is one replica at `main`; generic SQL/Chromium synthetic tests do not establish this gate.
5. **Measured performance:** compare baseline and candidate same normal paced consented workflow; outbound REST+GraphQL requests/min, local 429/503/refusals, safe-content first paint p50/p95, CPU/memory/eviction, browser scroll continuity, and no log drops. Do not count lower upstream 429 if Atlas substituted local refusals.
6. **Provider P0 contract:** Fedizen [#344](https://github.com/outlaw-dame/aura-social-atlas/issues/344) must expose complete owner-bound content/moderation revision or authorized older-window validation. First-page overlap, token generation, GraphQL `viewerModeration` and new-post previews are insufficient.

**Release disposition:** DRAFT/UNMERGED/NOT DEPLOYED. Feature gates remain OFF. A genuinely independent provider revision and authorized two-account/review/perf acceptance are mandatory before production.

### Group-directory background fairness

The public `listGroups` API remains interactive/ordinary when a user
opens the directory. Its internal `allGroups` traversal, which can
enumerate up to 30 pages on behalf of For You/membership discovery, now
explicitly uses the **background** admission class for every page. This
prevents long directory walks from consuming the ordinary Home allowance
under the verified distributed limiter. Pages already fetched concurrently
still coalesce at the caller; incomplete budgeted walks remain incomplete
rather than silently treated as complete.

## Leaf Codex re-review: new reply folding marker (P2)

The follow-up review at commit `60ad330b1b` found that successful
render-time thread reconciliation still returned an old `arrived` map
until the effect ran. The thread's fold-once rule can then decide to
collapse an entirely new branch before it is marked new. The synchronous
`selectThreadFrame` now computes BOTH the reconciled visible replies
and their new-arrival markers from the same provider result, with the
query's successful `dataUpdatedAt` rather than impure render-time
`Date.now()`. Existing markers persist, and incomplete provider context
does not resurrect old markers or replies. Regression checks verify a
new reply has a marker in the first authorized render frame.
