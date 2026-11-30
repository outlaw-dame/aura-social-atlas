# Atlas performance & scalability pre-merge review — 2026-11-29

**Scope:** Atlas is a Bonfire/Fedizen client; no secondary social authority. This is a measured staging audit, source analysis of open PRs, and explicit acceptance criteria. Healthy deployment, green unit tests, or low idle CPU are not a capacity benchmark.

## Observed staging state and measurement limits

Service: Railway `atlas-bonfire-client-staging / staging / atlas-web-staging`, 1 replica, from merge `5c15b457330509dc7c9b3d04cbdad8a150ed3584` (#315).

- Railway's 24-hour CPU metric: average ~0.00248 vCPU; max ~0.1875 vCPU (1,441 samples).
- Memory: current ~0.186 GB, average ~0.146 GB, maximum ~0.285 GB (same samples).
- Railway HTTP proxy error-rate and response-time dashboards returned **zero tracked requests / no latency samples**, because the service is reached through a separate Cloudflare tunnel. **Do not infer zero errors or low HTTP latency.**
- Runtime logs from `2026-11-29 15:43–16:55 UTC` included 18 `Fedizen rate limited` messages, 15 `Fedizen read slow` messages, 14 `Atlas unhandled request failure` messages, and a Railway logging throttle of `500 logs/sec` dropping `1,056` messages around 15:44 UTC. This is a bounded sample of 451 returned entries, not a full incident count.
- Block/mute reads repeatedly took 3.5–6.3 seconds with HTTP 200; 429s affected home, notifications, markers, following tags, individual statuses and account relationships. Most recently wait hints were 23–29 seconds for some routes.

These observations confirm upstream pressure and a diagnostic-logging incident, not the cause of the log storm, production capacity, end-user latency percentiles, or any particular violation of moderation.

## Implementation and risk audit

| Surface | Evidence and current risk | Action / merge gate |
| --- | --- | --- |
| Fedizen REST GET fan-out | Identical paths are already short-microcached; distinct status IDs and simultaneous feed/Spotlight reads still go through independent outbound requests. 429s confirmed. | This PR adds a bounded process-local admission queue: 12 ordinary GETs, 2 reserved moderation GET slots, 4 ordinary / 6 moderation concurrent per owner, max 64 waiting (48 ordinary + 16 preserved for moderation), max 8 waiting per owner and read class, FIFO ordinary-slot fairness, short ordinary and 6s strict moderation admission waits, check Retry-After before dispatch, failure closed. Simulated saturation and fairness tests required. |
| Moderation correctness | Strict block/mute pagination and content provenance must complete before personalized Spotlight; source visibility must not degrade under upstream failures. | Never show personalized discovery results from partial/incomplete moderation; reserved capacity does not grant permission. Add acceptance tests for errors, block/mute changes, multiple accounts and degraded Fedizen. |
| Rate-limit memory | 429 events kept in process-level arrays and account maps; bursts can exhaust memory over time. | Bounded recent events and account keys with a conservative shared throttle on eviction. Only retry after proven Retry-After; no aggressive retry loops. |
| Translation PR #314 | Global unbounded `made` and `detected` maps; unbounded `deviceQueue` promise chaining; conversation-wide Translate can cause simultaneous cloud dispatch; no live consent fence before retries. | Direct changes in PR #314 add per-source/account bounded 30-minute session caches, 2-way cloud budget, finite queue, live consent/locale/provider fence, update AI retry guards from #312, and rejection/overload tests. Require exact-head review/CI and real browser cases. **Do not merge #314 before these pass.** |
| Mini-player PR #316 (stacked on #313) | Original `EmbedStage` sampled styles, multiple clipping ancestors, hit tests and geometry unconditionally at ~60 frames/sec, even motionless or background. | Direct changes to #316 use event-driven RAF bursts, 500ms idle checks and 1500ms hidden checks. Test cleanup and no infinite mutation loop. Device/browser performance profile mandatory before merging. |
| Embeds PR #313 | Supported URLs map exact hosts/IDs, embeds click-to-load; small per-card client host effect. | Verify iframe count 0 before tap and 1 while active; no autoplay or unbounded preload; profile 100+ cards before merge. |
| Media viewer PR #318 (stacked on #314) | PhotoSwipe dynamically loaded on interaction; multi-image previews and full-size image display can increase network/memory. | Verify lazy image load, cancel/release full-size resources on close, carousel memory and mobile GPU use under 100+ cards, sensitive media protections and proper cleanup. |
| Following layout PR #309 | Single component layout/structural change, no newly observed data-layer fan-out. | Confirm no hidden extra fetches/subscriptions and no regression in older-post pagination. |
| Cloudflare tunnel / telemetry | Railway HTTP dashboard visibility incomplete for tunneled ingress; application error log storm can itself hurt efficiency. | Added one-minute, bounded per-route **outbound Fedizen** histograms (response-header latency buckets, 429s, transport failures) and eliminated alphabetic actor/post identifiers from route labels. This does **not** measure browser-visible latency or prove the log storm gone: verify on deployed staging, instrument the end-to-end client path separately. |

## Implemented telemetry and its interpretation

`src/lib/fedizen-read-telemetry.ts` aggregates only real upstream GET attempts after admission, in one **process-local** minute window. Each report includes outbound attempt counts, 429s, transport/5xx failures and approximate p50/p95/p99 **upper histogram buckets** of time to Fedizen response headers, per redacted structural route. The number of route categories is bounded to 48 with overflow; reports contain no usernames, tokens, cursors, account-specific paths or response bodies. On Railway Node, one unref'ed timer flushes the completed active window even if requests stop; there is no recurring idle timer. On an ephemeral Worker runtime, an incoming read or explicit flush remains the fallback, because the worker may stop after responding. Logging failure cannot make an application read fail. **A second, separately labelled counter** records local GET refusal events by reason (cooldown, bounded queue capacity, invalidated owner read). Never interpret falling upstream 429 counts as an improvement without checking these counts and the rate at which moderated content actually appears; local refusal outcomes are counted **once per calling GET**, including each caller of a coalesced refusal; upstream attempts are still counted once per real HTTP fetch. These counters are not a universal per-screen request denominator (cached successes and browser-only work are not included).

The release gate **is still open**: this code has not by itself established any reduction in upstream request rate, eliminated 429s, or measured UI p50/p95/p99. Use deliberately consented staging browser sessions; collect redacted summaries before and after deployment, and measure time to **visible moderated content** separately. Process-local metrics are not fleet-global admission, and tunnel-excluded Railway proxy HTTP panels remain insufficient for acceptance.

### SSR failure-log storm containment

`src/lib/bounded-failure-log.ts` caps unexpected SSR failure diagnostics at 10 fixed, sanitized lines per active minute; subsequent failures are counted and reported once (count-only) at the next window transition. Client-disconnect classification in `src/lib/client-abort.ts` still requires actual incoming request cancellation, avoiding false suppression of upstream resets. These changes prevent one error pattern from flooding the logging transport but do **not** establish that the underlying SSR disconnect cause or Fedizen upstream slowdown is resolved. Verify staging with an approved, bounded disconnect scenario and confirm Railway has no log drops.

### In-flight read invalidation after mutations

`fedizen-rate-limit.ts` now issues a bounded, opaque generation witness per Fedizen account/token hash, refreshed on every `forgetAccountReads` call (writes and connection changes). The authenticated REST GET path checks the witness **after** coalescing and again before caching a successful post. A pre-write GET finishing after the account's mutation returns a fail-closed 503 instead of restoring or displaying stale pre-write state. Across accounts, no witness is shared; eviction invalidates old witnesses rather than reviving them. This closes a cache-resurrection race independent from per-process backpressure. Mocked simultaneous read/write, account isolation and bounded-generation eviction tests are in `tests/fedizen-stale-read.test.ts`.

### Bonfire GraphQL mutations and post-write read consistency

`requestBonfireGraphQL` already fences cached authenticated reads before each mutation (no automatic mutation retries). It now **also invalidates on exit**, including when a write's network/response result is indeterminate: an authenticated REST read completed while the mutation was in flight must not remain cached after the write. `tests/graphql-mutation-read-fence.test.ts` simulates a successful write and an upstream-committed write whose response was lost, and verifies fresh owner data is read afterward without replaying the mutation.

### Retirement fence for late-start requests after disconnect

A token-hash generation alone cannot stop a handler that captured an old token
before disconnect and begins its **first** read afterward. The candidate now
retains a bounded, process-local retired-grant set: `forgetConnection` and the
durable pre-change Fedizen grant retirement invalidate old reads and refuse
fresh REST and GraphQL dispatches with that token. Only a fresh successful
owner-scoped `tokenFor` database lookup activates the matching token hash
again; a stale, evicted connection lookup cannot reactivate it. Over 5,000
retired grants, evicted tombstones enter conservative
`requireValidatedGrant` mode, so eviction cannot silently authorize old
requests. No raw tokens are recorded. Tests in
`tests/fedizen-grant-retirement.test.ts` cover late-start GET/write,
GraphQL, replacement grant isolation and overflow, while the existing
connection-boundary suite checks database cache invalidation.

**Boundary:** This is a single-process guard. Cross-replica revocation remains
unproven without a shared grant lease/revocation witness; complete fail-closed
signout still requires live end-to-end verification, including revocation
uncertainty and client state. Issue #325 documents the threat schedule and
acceptance gate. Do not claim distributed authorization certification.

## Capacity/architecture limits

**Update, 30 Nov 2026 — what Fedizen enforces.** Bonfire v1.1.0-rc.1 limits its Mastodon API to **60 requests per 60 s per client address**, fixed window, `Retry-After` only (`bonfire_api_graphql` `masto_compatible_router.ex` at the commit rc.1 pins, `014416b`; `bonfire_ui_common` `rate_limit.ex` keys by `conn.remote_ip`; Hammer 7.5.1's default fixed window; `RATE_LIMIT_API_MAX` / `ENABLE_RATE_LIMIT` on the instance). Every Atlas reader shares Atlas's one address, so the per-owner concurrency of 4 does not decide how many reads succeed; the count per minute does. `src/lib/fedizen-instance-budget.ts` now keeps that count (sliding 60 s, 54 by default, priority classes, local refusal when spent). Whether Fedizen's operator changed the default was not confirmed; every wait hint logged on 29 Nov (1–38 s) fits a 60 s window. Still open: fewer REST reads per screen (per-post reads are the bulk), GraphQL's own limit on v1.1.0, and a shared count before a second Atlas server.

The new Fedizen REST admission budget lives in the one web process. When Atlas scales to **N replicas**, its possible aggregate outbound request rate can grow approximately N-fold. This is not a cluster-global limiter. **Do not increase web replicas or assert horizontally scalable Fedizen ingestion** until a shared coordinator or central egress gateway enforces global concurrency/RPS and per-user quotas, with timeouts/leases, release on crash, and chaos tests. Keep OAuth secrets and moderation results owner-scoped. A distinct service can coalesce public reads but never share private responses across accounts.

The queue does not fix slow upstream query execution and is intentionally not a substitute for server-side indexes/Bonfire GraphQL optimization. Moderation correctness, explicit user filtering, and the strict fail-closed behavior take priority over displaying content rapidly.

## Acceptance gates (all pending unless individually observed)

1. Exact-head typecheck, unit/security and full web/Device Lab builds; clean code review after final patch; no stale PR base or unresolved thread.
2. Behavioral test: 100 concurrent simulated requests, multiple token/account keys, 429 during wait, cancellation, moderation reserved slots, queue expiry, in-flight read epochs invalidated by owner writes **before queued dispatch**, no leaked private payload and no unbounded growth.
3. A **controlled, consented staging** navigation/test with timestamps and representative independent accounts: measure Fedizen requests per screen, 429 counts, block/mute coverage, end-to-end p50/p95/p99 to visible safe content. Never load-test the public Fedizen server indiscriminately.
4. Validate old/new request counts under same staging scenario (prefer synthetic upstream with latency injection) to demonstrate lower amplification; CPU, RSS, pending queue, event-loop delay and no log drop.
5. Two-browser independent source-language/locale simulation and cached translation when signed in/out; switching owner, provider and consent mid-request must not dispatch a new cloud fallback.
6. PR #316 mobile performance capture: 60s stationary audio+video, 60s continuous scrolling, background/foreground, route transitions, overlays and drag. Static mode should not perform 60 style/layout hit tests per second.
7. Multi-replica and large-scale release require a global egress budget and app-level telemetry with an error budget (not available from Railway's tunnel-excluded HTTP dashboard). Mark gate **blocked** until demonstrable.

## References inside this repository

`src/lib/fedizen.server.ts`, `src/lib/fedizen-read-budget.ts`, `src/lib/fedizen-rate-limit.ts`, `src/lib/fedizen-microcache.ts`, `src/lib/moderation-cache.server.ts`, `src/lib/voice-activity.server.ts`, `src/components/social/VoicesToKnow.tsx`, `src/components/social/useTranslation.tsx` (PR #314), `src/components/social/EmbedStage.tsx` (PR #316), `src/lib/media-viewer.ts` (PR #318). Relevant incident: #317.
