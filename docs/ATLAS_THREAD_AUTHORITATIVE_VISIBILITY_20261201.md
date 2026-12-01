# P0 #344 — conversation visibility and stale-reply containment

**Source-only release hardening, 2026-12-01. Provider revision contract #344 and distributed response lease #325 remain open.**

## Previously unsafe path

`getFedizenThread` previously stored a successful personal status and all ancestor/descendant replies in a 15-minute process cache. On a Fedizen timeout, upstream 429, or unavailable context, it could return that old thread with a 'stale' badge—even if its author had since deleted a reply, changed the audience, or blocked the viewer. A per-process token hash/read epoch does not capture external Fedizen moderation or federation changes. Moreover, the React thread reader could retain old reply branches in component state through `reconcile(..., complete:false)`, and reopen a feed seed from an old query before current provider authorization.

## This change

- `getFedizenThread` requires a `beginOwnerReadBatch` owner/consent witness before either personally authorized provider GET, then a publisher witness after all enrichment. The durable SQL path remains OFF unless `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified` is accepted across deployed replicas.
- The status and context GETs use `freshProvider:true`, which bypasses retained process response/status caches while retaining in-flight coalescing, per-account scheduling, circuit breaker, Retry-After and the shared quota flag.
- If either network read returns 401/403, the conversation is withheld. If Fedizen confirms the status as 200 but cannot provide its context, Atlas returns **only that freshly authorized post**, with no cached replies; if the post is unavailable, returns an empty error result. 404 never returns retained content. No retry loops or new requests.
- The React hook no longer loads an old feed-card seed or previous thread query data into the reader before a success **after mount**. Private thread query bodies are not retained after unmount. A denied/error response clears the prior view, and a partially successful fresh post **replaces** rather than merges old replies. Origin replies are disabled on partial errors.
- The now-unused 15-minute server thread-cache module and its stale-body unit tests are deleted. Unrelated rate-budget tests are retained in `tests/thread-budget.test.ts`. Future maintainers must not restore private replay without a complete provider-authoritative content revision contract.

## Acceptance, privacy, UX and performance

- CI must pass real TypeScript, Atlas/Device Lab builds, existing thread retry behavior and tests that ensure no offline reply replay, no per-mount cached query hydration, latest provider 401/403 veto and owner-gated publication.
- Expected UX change: when Fedizen refuses/is unreachable, a conversation body is hidden instead of being shown with a stale badge. When status is freshly available but context isn't, readers still see that post without uncertified ancestors/descendants.
- Expected performance: two real provider GETs each requested thread/refresh, rather than short-lived process cache hits. This stays behind the existing read scheduler and rate budget. Measure per-owner request frequency, 429s and p50/p95 in Railway staging before release; reduce refresh cadence rather than reintroduce private stale data.
- No result here can certify remote moderation/content revision for older windows (#344) or make a final SQL check atomic with byte delivery (#325). Those issues remain release-critical and open.
