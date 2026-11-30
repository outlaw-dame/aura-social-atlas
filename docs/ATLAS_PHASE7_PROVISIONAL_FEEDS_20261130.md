# Atlas Phase 7 — provisional device cache and provider-authoritative first render

2026-11-30 · Draft branch stacked on #341 → #340 → #339 → #338 → #337 → #336

## P0 discovered during review

The prior implementation verified Atlas session, exact Fedizen grant UUID and IndexedDB tombstone before inserting a persisted public feed directly into the Home/For You/Local TanStack query. **Grant validity does not attest to current Fedizen block/mute state, delete, or audience.** Example: someone signs out, blocks a creator directly in Fedizen, and signs back into Atlas with the same OAuth grant; the prior page could be rendered before a current provider request. A previously public post could also have been deleted, made followers-only, or removed from the timeline. The optional server-side Home `keptHome` fallback and browser `savedHome` stale-if-error transformation reinforced that weakness.

This phase rejects that inference. It does not pretend the provider has a moderation-revision API that its deployed instance does not support.

## Changes

1. Every new Home/For You/Local reader cancels and removes that feed's first-page and **older-cursor** queries before the authenticated identity read declares the reader ready, even when handle and grant UUID match. Home also evicts its native Bonfire GraphQL Home and per-status detail queries; a fresh REST first page cannot authorize old native cards. Settings, other feed keys, messages and other accounts remain untouched.
2. IndexedDB snapshots are never inserted into renderable `fedizen-*` query keys. Home and For You skip disk hydration entirely until a provider-native revision witness exists. Existing disk writes remain owner/grant fenced, but writes are not a right to display.
3. Local may carry its persisted PUBLIC-only page as an **unrendered provisional candidate**. Only a server `{unchanged:true}` returned after a complete provider first-page read, exact SHA-256 equality, and two fresh owner grant DB checks can release its bytes.
4. Just before accepting a Local unchanged response, the browser rechecks **both** the in-process revocation epoch and the IndexedDB durable cross-tab fence. A suspended tab that missed a broadcast cannot re-adopt a revoked page. It also refuses to overwrite a newer query response while the provider read was in flight.
5. Conditional Local server reads use `freshProvider: true` which bypasses the existing 3-second **retained** process microcache, without losing in-flight coalescing. A previously cached successful REST read is not an independently fresh representation.
6. Home no longer replays the process-local 30-minute copy when Fedizen is unreachable, and its browser does not fill a failed current response from an old session. The unreachable-state UI remains available to retry. Unused server retention code and client stale-if-error transformer were removed.
7. Home's first-page staleTime is now 30 seconds rather than Infinity, and it rechecks on window focus. Existing controlled Home Latest and older-page cursor code remains; no unbounded polling or retry is added.

## Explicit trade-offs

- **Cold/reopening first-safe-content now requires a successful provider request.** Previously cached Home/For You posts are not used for first paint, even if public. Measure effect on UX, latency and availability; *never* weaken authorization to improve the number.
- Local's conditional match still makes one real provider read and extra Supabase grant checks. It saves device response bytes, **not** upstream rate budget.
- Reading and persisting a cache remain available as an optimization contract for a later provider-supported revision. If this contract proves low value, disable unneeded writes rather than grow abandoned storage.
- A page ALREADY on screen can still become stale after a remote moderation/deletion change between provider updates. The separate native authoritatively versioned moderation/content contract is still a P0 production gate. The new focus recheck reduces exposure but does not prove immediate external invalidation.
- `getFedizenHomeLatest` still merges newly discovered posts without a complete provider revision for all older pages. Do not claim that an unchanged OAuth grant or an overlapping page proves that blocked/deleted content is absent.
- Provider-current content can include personalized/privileged visibility; the browser must never persist any non-public pages. Existing strict public-only durable storage remains.

## Verification

- Pure TanStack Query test: same-grant/handle reader discards stale Home/For You/Local while retaining other owner/messages/settings, and an in-flight canceled result cannot repopulate the removed query.
- Source/contract regression: no disk snapshot inserted into renderable query, Local candidate only, fresh-provider transport via zero-retention singleflight, two grant witnesses, cross-tab fence after network return, no server/browser Home stale-if-error.
- Full project CI: TypeScript, all security/unit tests, real Chromium storage/ownership/visibility integration, gateway+Postgres and production/Device Lab builds.

## Release gates, no exceptions

- Independent security review of #336–#342 and this fail-closed decision.
- Two consented Fedizen accounts: block/mute/delete/post privacy changed directly in Fedizen in **another** tab/device, then reopen Atlas. Confirm zero cached content before current authorized provider answer.
- Cross-tab suspension, same-handle OAuth renewal, external sign-out/reconnect and failed Fedizen reads; Safari/WebKit, Firefox, Chrome and iOS real storage acceptance.
- Cold/warm first-safe-content timing, total provider REST/GraphQL requests, Atlas refusals, 429s, DB RPC p50/p95, CPU/memory and IndexedDB overhead. Verify no hidden retries and no replication of sensitive content.
- Controlled Railway canary AFTER independent review; feature flags remain OFF. Merge chain only sequentially once reviewed CI, staging migration and acceptance align with exact SHA.

**State:** This draft is not merged/deployed. Staging shared-budget SQL from Phase 6 was applied, but Railway staging remains on `main`, one replica; both conditional Local and shared-budget flags remain off. No change to production DB.
