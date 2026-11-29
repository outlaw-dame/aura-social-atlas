# Fedizen read-backpressure controlled staging acceptance
_Last updated: 2026-11-29. Candidate: Atlas PR #319. **LIVE CANDIDATE ACCEPTANCE NOT YET EXECUTED.**_

## What this gate establishes

PR #319 changes per-process admission, local refusal behavior, owner read invalidation,
and aggregated diagnostics. Green CI, four workflow conclusions, Codex review or
low Railway idle CPU/RSS **cannot establish** improved user-facing response times
or prove that fewer upstream 429s were not merely replaced by local 503s.

Production behavior remains **single-replica only**. A shared multi-replica outbound
budget, if capacity increases, is a separate release gate and is **not** provided
by this candidate.

## Safe setup and provenance

1. Record actual immutable SHAs for baseline `main` and the PR candidate, plus
   the exact Railway deployment IDs, UTC test windows and the approved tester(s).
   Never compare data from different revisions without those identifiers.
2. Use the existing **staging** environment and only owner-consented, synthetic
   or dedicated test accounts (prefer two unrelated Fedizen grants). Test
   accounts must have distinct blocks, mutes, keyword/domain settings and
   followed identities. No personal identifiers, access tokens or private
   response bodies may appear in screenshots, traces, logs or exported tables.
3. A canary must run the **candidate code**, not the current `main` deployment:
   deploying PR code to an isolated preview or a tightly controlled,
   reversible staging window is mandatory. Do not switch branches while
   unrelated testers are using staging. Record the previous source revision
   and restore it on failure. Never point production at the PR branch.
4. Keep the Railway web service to **one replica**. Do not run a public Fedizen
   load test, bypass Retry-After, re-enable non-consensual scraping or
   switch off moderation. A synthetic transport can exercise hundreds of
   requests; live Fedizen should only receive normal, paced navigation.

## What to measure

| Signal | Source | Important distinction |
| --- | --- | --- |
| Browser navigation to **first visible, verified-safe content** | Browser Performance marks or a manual/Playwright trace with explicit item-visible verification | Measure on client, not only server response headers; distinguish blank/unsafe/partial output |
| Page request counts by screen and service | DevTools network trace / sanitized script summary | Separate Atlas requests, upstream Fedizen requests, and discovery gateway; do not log bearer URLs |
| Outbound Fedizen GETs, HTTP 429, HTTP 5xx, transport failures | `Fedizen read metrics (aggregated, redacted)` in runtime logs | Time-to-headers histograms; `p95UpperMs` is a **bucket bound**, not a precise end-user percentile |
| Atlas-side cooldown, queue-capacity, stale-read refusals | `localRefusals` in same report | Must not interpret lower upstream 429 without comparing these and safe-content completion |
| 429 Retry-After compliance | Known test grant logs and synthetic upstream trace | Verify no premature dispatch or unbounded sleepers |
| RSS, CPU, event-loop responsiveness and log drops | Railway 5-minute/1-hour metrics; bounded process diagnostics where available | App served via Cloudflare tunnel: Railway proxy HTTP graphs are not an authoritative request denominator |
| Owner moderation fidelity | Fedizen and Atlas test settings verified before/after each scenario | Remote cards must be withheld on incomplete strict block/mute lists, revocation or stale owner snapshots |

Never aggregate two different owner grants into a shared response cache. Keep
the report privacy-preserving and process-local. Exclude credentials,
identifiers, content text, and unredacted URLs.

## Deterministic simulated acceptance (CI)

Before touching staging, run full exact-head CI plus deterministic tests.
The existing suites cover a 100-request burst, 12 ordinary / 2 reserved
moderation slots, owner limits, queue timeouts/fairness and 429 rechecks.
Additionally require `tests/fedizen-stale-read.test.ts` and
`tests/graphql-mutation-read-fence.test.ts`, including the queued pre-write
read never being dispatched after invalidation; `tests/fedizen-read-telemetry.test.ts`
must cover **refusal-only** windows and one-shot quiet-window flushes.

Use a synthetic fixed-rate/latency upstream to compare candidate and baseline
at the **same** request mix, seeded delays, successful/429 distribution and
concurrency. Report admitted/queued/refused/served counts and tail latencies;
do not invent performance savings from complexity bounds alone. Do not
auto-relax security or moderation filters to improve the metrics.

## Small, consented live navigation matrix

Run baseline and candidate with the **same** browser, device class,
network conditions, accounts and content state as closely as possible.
Measure cold and warm loads separately. Use a short, bounded session of
normal navigation; do not script high-RPS public traffic.

| Screen / condition | Expected result |
| --- | --- |
| Following/Home; first visit and warm revisit | Fedizen owner posts appear when eligible; no duplicate dispatch storm; normal mutations revalidate stale owner state |
| Notifications and individual post/thread | No artificial blank content from queue starvation; correct order, unread/seen state, replies and media |
| Spotlight with blocked/muted author, instance and keyword cases | Blocked and muted items never appear; remote items withheld if owner policy incomplete; valid content appears without awaiting unrelated trends |
| Open conversation while blocking an author or reconnecting owner | Previously in-flight results cannot repopulate pre-change state or escape into rendered content |
| Two independent signed-in accounts | No cross-owner posts, moderation, token hash, translation or cache mixing |
| Simulated upstream slow/429, synthetic transport only | Bounded queue, reserved moderation, Retry-After honored, explicit fail-closed UI, recovery without infinite retries |
| Browser abort / navigation away | No unbounded SSR exception storm, no private data in logs, no late UI state update |

For any sample, track `shownSafeContent`, `visibleItems`,
`completedWithoutStaleOwnerState`, and `localRefusals`; a fast empty feed
is a regression, not a performance victory. Use an adequate sample to
interpret percentiles: short, consented live sessions establish smoke-test
behavior but **do not support a statistically stable p99**. Calculate
repeatable p95/p99 on synthetic upstream cases without burdening Fedizen.

## Rollback and stop conditions

Stop and revert the canary if there is **any** leak of blocked/muted
material, cross-account content, stale state after a write/reconnect,
unauthorized credential access, repeated uncontrolled retry or redirect,
unbounded memory growth, log throttling, persistent increased local
refusals, or empty results where the verified baseline returned safe
content. Preserve a small redacted evidence bundle with timestamps and
deployment IDs; keep credentials in GitHub/Railway secrets, not artifacts.

**Pass** only when the latest candidate has green CI and resolved review
findings; the controlled comparison identifies no moderation/privacy
regression, demonstrable safe-content completion, acceptable queue/refusal
behavior, and no amplification of 429 or log drops. Keep the PR open and
the rollout blocked while any mandatory live evidence is missing.

## Live-owner workflow caveat

`.github/workflows/fedizen-spotlight-acceptance.yml` executes
`offline-contracts` for PRs. The `live-owner-spotlight` job is intentionally
skipped unless **manually dispatched on `main`** with approval in the
`fedizen-integration` GitHub environment. Its success does not exercise
an unmerged PR branch. The presence of configured secrets does not
authorize copying those secrets into an untrusted PR run.

### Evidence record (to complete after the canary)

- Baseline SHA / deployment ID / UTC interval: **NOT COLLECTED**
- Candidate SHA / deployment ID / UTC interval: **NOT DEPLOYED**
- Owner-consented test account count: **NOT OBSERVED**
- Synthetic load paired results and latency bands: **NOT COLLECTED**
- Normal live safe-content completion and latency observations: **NOT COLLECTED**
- Outbound 429 vs Atlas-side local refusals: **NOT COLLECTED**
- CPU / RSS / log dropped-record check: **NOT COLLECTED**
- Revocation, blocked-content and owner isolation verification: **NOT RUN**
- Reviewer, decision, rollback/merge timestamp: **PENDING**
