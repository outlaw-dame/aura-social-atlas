# Atlas Phase 9 — provider-authorized conversation reader

**Date**: 2026-11-30. **Candidate**: draft stacked on PR #343. **Status**: not merged, not deployed.

## Defect

The previous thread reader displayed a tapped seed or a post copied from any other
cached feed **before Fedizen authorized the current read**. When the current
provider GET failed, the server could return an owner/grant-scoped full
conversation from a 15-minute process-local cache. Its grant epoch did not
observe another user's post deletion, audience change, external block/mute or
the current viewer's direct changes in Fedizen. React kept an older rendered
thread when subsequent provider reads returned no root. An old native or origin
query could also remain across a changed authorization epoch.

## Changes

- Remove the private 15-minute retained conversation body and the cross-feed
  optimistic post seed; no old root, ancestor or descendant is an authorization
  witness during 429/503 or an unknown 401/403.
- Each component mount obtains a unique reader scope, and every requested
  owner/cache-epoch change has a distinct TanStack query key. A late response
  from a prior owner or revoked cache epoch is ignored.
- A definitive denial on either root or context request yields no post body.
  A fresh root with a transient context outage may display the **newly
  authorized root only**, without stale previous replies. No old rendered
  thread survives a failed root read.
- Remote-origin reply queries use the exact reader and owner epoch partition
  and cannot render while the current provider thread is incomplete.
- Preserve the existing rate-budgeted foreground vs passive polling, bounded
  retry delays, request singleflight, and scrolling/arrived indicators on
  complete successful provider reads; remove stale-process fallback only.
- Remove unused old thread-body cache and cross-feed cache-search helper.
  Preserve independently useful budget tests in their own file.

## Deliberate limitations and release gates

- This stops **replay of stale bodies when a new authorization fails**, not
  every possible change between two successful provider reads. If a remote
  author deletes a reply immediately after a 200 and before the next 45-second
  refresh, Fedizen exposes no complete revision/push witness to inform Atlas.
  The provider-side contract in issue #344 is required for strict immediate
  revocation and complete conversation-wide/older-window coverage.
- Browser first safe paint may become slower because a previously cached
  seed can no longer paint before a real provider answer. Compare warm/cold
  safe-content paint, not blank-layout speed, on the consented candidate.
- Any rate-limited or unavailable read now visibly withholds private thread
  bodies rather than pretending to be current. Never bypass the shared
  Fedizen 54/minute budget to conceal this state.
- Exact-head CI, independent review, real two-account Fedizen acceptance,
  Firefox/WebKit/iOS, process restart/multi-replica behavior, and a controlled
  canary must precede merge/deployment. A passing synthetic test alone is
  not authorization or a substitute for the provider change.

### Enrichment race fence

- Capture the provider bearer read generation before the root/context requests.
  After any network enrichment and immediately before returning a post body,
  verify that the same-process grant is still usable and that the original
  read epoch has not changed. A locally observed disconnect or mutation
  cannot publish a pre-change post after asynchronous author/avatar work.
- This is intentionally NOT described as a cross-replica authorization
  witness. A durable provider-issued revision/lease remains a release
  dependency under issue #344.

## Tombstone data minimization

A previously rendered reply may disappear from a complete current provider
conversation because its author was blocked, muted, deleted or its audience
changed. The original tombstone implementation retained old author, handle,
profile URL, timestamp and the full nested `replyTo.post` object. All such
fields must be removed from placeholder objects. Preserve only the opaque
post ID and optional bare parent status ID required for thread topology;
a neutral placeholder label substitutes for the original author. This
minimization applies to both current deletions and legacy placeholders that
could remain in a retained client view.

### Render-time query identity

A new successful network result updates TanStack Query data synchronously
before the React effect reconciles displayed replies. The prior thread could
otherwise survive for one render frame even after the provider-authoritative
response had removed a reply. A displayed View now records its exact source
query result; render chooses it only while `view.source === q.data`.
A newer result blanks the old reply set until reconciliation commits.

## Same-owner query purge and refetch-error replay

A successful thread query can remain in TanStack Query's `data` after a later
network refetch raises an error. A matching `view.source === q.data` alone is
insufficient to prove renewed authorization. Rendering now also requires
`!q.isError`, so an unresolved transport failure cannot fall through to an
older root or reply set. External-origin reply results are likewise withheld
after their own query enters an error state.

The existing owner feed revocation fence now removes `fedizen-thread` and
`origin-replies` query families (strictly matching owner ID in the query's
second component), in addition to Home, saved and native details. Old
authorization-scoped thread and origin bodies are deleted from memory, not
merely hidden by the next device epoch; unrelated owner data and direct
messages remain untouched. Security tests assert same-owner eviction and
cross-owner isolation.

### Executable regression for TanStack's error-with-prior-data transition

The exact provider/owner/read-epoch render predicate is now in
`thread-render-authority.ts`. `tests/thread-render-authority.test.ts`
first exercises changes of owner, reader mount, cache epoch, provider result,
and terminal error synchronously. It then uses an actual
`QueryClient`/`QueryObserver` with a previously successful result and a
failed provider refetch, demonstrating that old data remains in the query
object but is rejected by the render predicate. This replaces dependence
on a brittle string-match-only safety assertion.

## Raw origin-context replay eliminated

The server's former process-wide 60-second cache of remote-origin reply
bodies survived external deletions and audience changes, with no provider
revision to invalidate it. Phase 9 now retains raw origin results **only
while an identical remote public-context GET is in flight**. The bounded
singleflight pool caps distinct remote origin requests at 24 per server
process and discards completed data and failures immediately. Over-capacity
and transport errors return no replies, never an older answer. Tests cover
simultaneous coalescing, one request after the previous completion, capacity,
error cleanup and eventual recovery.

This is NOT a complete cross-server authorization witness: a remote post
can still change between any successful public-origin GET and the viewer's
next read. The origin API and per-owner moderation checks are separate
boundaries, and issue #344 remains required for stronger consistency.

## Reviewer P1: preserve reader UI state on successful refresh

Independent Codex review found that comparing a stored response identity before
React's update effect can momentarily unmount the conversation on every
successful provider refresh, resetting expanded replies and scroll anchors.
`selectThreadFrame` now computes the authorized, reconciled thread during
render when the current provider result changes. Only a real failed query,
owner/grant/reader mismatch, absent root or unverified status withholds content;
a successful changed response keeps the same mounted conversation subtree.
Executable tests cover reply deletion, edits, arrival, partial context and
failed refetches, in addition to the existing TanStack error-with-old-data test.

## Reviewer P1: native Home revocation on return to tab

The native GraphQL page is optional and its "new posts" preview is not a
complete authorization witness. Previously that hook silently dropped
disconnected/permission-denied latest responses while the REST Home poll was
disabled in native mode. The native preview now detects definitive failures
with owner and device-epoch guards: a disconnected grant revokes all owner
feeds, while a disabled/native-only permission error withholds old native
and REST fallback bodies before a fresh REST Home read. During native Home
sessions, a bounded 30-second gated focus/visibility/online return checks
current REST Home authorization without adding an independent steady
poll. All such reads still count against shared Fedizen admission.

## Reviewer P2: active-feed query eviction

Removing an active TanStack query does not guarantee its mounted observer
loses previously authorized bodies, and subsequent invalidation misses the
removed query. The owner revocation fence now **resets active feed-derived
queries** to empty and leaves them attached for fresh provider reads; it
**removes only inactive entries**. Disk epoch fencing and cross-tab signals
still happen before the first await. The regression mounts a genuine Saved
QueryObserver and verifies old body removal and active refetch eligibility.
Reset work is not awaited past the immediate state clearing, so slow Fedizen
cannot hold a block/edit mutation's completion.

## Reviewer P2: successful cache writes, settled failures and Local hydration

The first-page disk writer checks exact object identity to distinguish a
current server response from a client mutation. TanStack Query's default
deep structural sharing may substitute an old object for an equivalent
fresh provider result, causing the validated device snapshot to stop
advancing. Home, For You and Local now disable structural sharing **only on
their bounded first-page authority queries**, so exact queryFn return
identity remains meaningful. Broader app queries retain structural sharing.
An exception/terminal error can no longer leave Home or a pending
For You/Local identity gate in a permanent `loading` state.

The Local signed-in fallback already remains in its loading state until
`useDeviceFeedReady` completes; no public request is intentionally added
during a pending authorized grant or cache read. Candidate first-safe-paint
and observer-render cost remain staging measurement gates.

## Reviewer P2: PostgREST stale schema cache during consent

A staged database that has not yet refreshed its schema can return
`PGRST204` when `client_id` or `cache_generation` is absent, whereas
PostgreSQL may return `42703`. The OAuth upsert now handles both **only
when the error message names one of those optional fields and indicates a
missing-column/schema-cache problem**. An unrelated SQL/privilege/schema
failure remains fatal and does not cause an unsafe retry or a hidden grant
mutation. Pure tests cover both PostgREST and PostgreSQL shapes.

## Reviewer P2: stalled optional IndexedDB and sign-out progress

A browser IndexedDB `open()` can hang without firing success/error/blocked,
and a transaction may never deliver completion. New bounded 4-second
deadlines reject the optional storage operation in either case; any late
opened connection is closed, and a late upgrade or transaction is aborted
when possible. The synchronous in-memory authorization epoch is still
rotated before storage work begins, so failed storage never authorizes old
bodies. Device-cache readers already treat optional storage failure as
an empty candidate. Sign-out may finish without disk persistence when the
browser breaks storage; every future hydrated page still needs fresh
server-grant verification and provider-side confirmation.

## Reviewer P2: complete shared Fedizen admission coverage

Previously public group GraphQL directory, topics and feed queries called
`fetch` directly, bypassing the local GraphQL allowance, shared PostgreSQL
RPC and distributed provider 429 cooldown. They now use a single bounded
one-attempt query dispatch with local reservation plus atomic distributed
claim and current cooldown check **before** sending to Fedizen. Responses
are JSON-size limited (1 MiB), redirects prohibited, no user tokens, error
bodies or group names in logs. Directory/topic enumeration consumes the
background class, preserving room for interactive Home. An upstream 429
extends the independently coordinated GraphQL cooldown.

Credential verification also bypassed the shared REST pool because a freshly
issued OAuth bearer is not yet registered in the active-account ledger.
It now claims a priority local and shared REST slot before requesting
`verify_credentials`; 429 propagates into the shared REST cooldown, without
retrying OAuth exchange or writing a grant on failure. No OAuth bearer
is sent to the budget database.

### Native-only permission failure cannot revive stale native cards

When GraphQL latest returns a definitive native identity or authorization
failure, its previously successful infinite query must not become renderable
again merely because a fresh REST Home returns 200 and advertises the native
feature flag as enabled. The native projection is now suppressed for the
exact Atlas owner plus OAuth grant generation, with old native pages withheld.
A new consent generation may negotiate native again; a native-only denial
does not unnecessarily revoke the legitimate REST provider grant.
