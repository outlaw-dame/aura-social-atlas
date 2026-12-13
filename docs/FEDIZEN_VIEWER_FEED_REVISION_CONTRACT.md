# Fedizen → Atlas: complete owner-scoped feed authorization and revision contract

**Proposed provider/flavor API · 30 Nov 2026 · NOT implemented or deployed.**
This document specifies the next missing production dependency after Atlas Phase 8 (PR #343).
Atlas is a Bonfire client. Fedizen/Bonfire must remain the authority for the user's feed,
visibility, moderation, and OAuth rights. This is an **additive provider contract**, not
a proposal for Atlas to maintain a second social database or per-user shadow moderation index.

## Why the existing REST API cannot certify cached pages

`GET /api/v1/timelines/home?limit=20` provides the provider's current *first page*, not a
snapshot-wide authorization revision. `max_id`/`since_id` are pagination boundaries, not
proof that posts on an older cached page remain eligible. Mastodon streaming can announce
some status deletions, but absence of an event (including while disconnected) is not a
complete witness for external block/mute, group/audience, private-post, edit or import
changes. The current Fedizen deployment has no verified complete owner-scoped revision API.

Phase 8 therefore evicts on a detected first-page disappearance but cannot validate posts
below the last shared anchor. A remote 401/403 must still fail closed. Provider transient
429/503 must never turn into an invented new revision or an unbounded client poll.

This contract supplements the separate
[`viewerModeration` contract](FEDIZEN_NATIVE_MODERATION_API.md) for Spotlight.
The two are **not interchangeable**: a revision of the viewer's own blocklist says
nothing about a remote author's deletion or audience change.

## Required semantics (normative)

1. **Identity and scope**: only an authenticated delegated Fedizen owner may request a
   snapshot. Derive viewer identity from the validated provider bearer. Never accept an
   arbitrary `userId`, client-supplied account handle, administrator override or actor
   identifier as authority; Atlas still checks that returned identity matches its
   current owner-bound Fedizen connection.
2. **Completeness**: each response MUST declare whether it covers the *specified feed
   and cursor/window*. `complete: true` must include all effective policies (account
   blocks/mutes, domain/instance blocks, follows, circles and membership, native keyword
   boundaries where applicable, deletes, edits and visibility/audience changes,
   local/remote ingestion and revocations). If coverage is partial or a source is
   unavailable, report `complete: false`/unavailable. Do not silently skip an event.
3. **Revision safety**: revision is an opaque, non-secret, bounded token issued by the
   provider after a consistent authorization/content read. It MUST change whenever a
   prior page in its declared scope may cease to be renderable or change its contents,
   including mutations made directly through Fedizen or via another client. It MUST
   survive process restarts and respect transaction ordering across provider replicas.
   A timestamp, random token generated on every read, OAuth bearer hash, page cursor,
   max status ID, ETag of *only the first page*, or client-computed post-ID set is NOT
   a complete revision. Avoid user-enumeration and leaking other users' policy data.
4. **Reads and races**: a page and its scope/revision are obtained from a consistent
   provider-side authorization boundary, or the provider reports an explicit race.
   If visibility changes during the read, the server cannot return a falsely complete
   snapshot. Prior tokens used for a conditional page read must be checked within the
   same boundary; on mismatch, return a typed stale-revision response with NO cached
   post bodies and an instruction to restart from the head. A new but invalid token
   must not make the old cached body acceptable.
5. **Coverage across time/windows**: either the provider supplies a genuinely
   viewer-feed-wide revision (including older posts), **or** every cached cursor/page
   has an individually scoped revision and cheap read-side revalidation. Callers may
   reuse an older page only after a provider-certified, owner-bound, still-current
   validity decision covering every post and its presentation fields. A first-page
   revision alone is insufficient.
6. **Permission failures**: 401, consent withdrawal, unauthorized scopes, identity
   mismatch, incomplete revocation signal and malformed responses are non-renderable.
   A 429/503 is *unavailable*, not an authorization grant; do not silently rehydrate
   historical disk pages because a revision check timed out. No personalized
   results or policy detail may appear in shared/CDN caches.
7. **Resource bounds**: avoid per-follower synchronous fanout on every write, unbounded
   actor walks, cross-instance polling, unindexed full-feed hashes and expensive
   point-in-time scans. The provider can use its canonical feed/visibility indexes and
   durable change ledger or bounded per-window validators. Atlas must be able to
   conditional-read cached windows without spending a new full page on every focus.
   Explicit caps, timeouts, backpressure, multi-tenant budgets and no retry storms.

## Candidate additive response (illustrative, NOT a deployed schema)

A provider may implement this as an authenticated GraphQL query in the Fedizen flavor,
or as a fixed REST resource. The names below are proposed and must NOT be sent to the
deployed Fedizen instance until compatibility and owner-isolation tests pass.

```graphql
query AtlasViewerHomeWindow($after: String, $ifRevision: String!, $ifWindow: String!) {
  viewerHomeWindow(after: $after, ifRevision: $ifRevision, ifWindow: $ifWindow) {
    status              # CURRENT | STALE_REVISION | INCOMPLETE | DENIED
    complete            # only CURRENT + complete true may certify the requested window
    feed                # HOME
    viewerHandle        # derived from Fedizen's validated bearer, NOT arbitrary input
    revision            # opaque token, bound to owner/feed/scope
    scope               # FEED_WIDE or WINDOW_ONLY
    validatedWindow     # must match the requested provider-issued window token
    unchanged           # explicit bool; TRUE only if all presentation fields are unchanged
  }
}
```

**Conditional response:** `CURRENT + complete=true` may authorize a stored page only
when the provider explicitly reports that *that page/window and its content fields*
are unchanged. Otherwise return freshly authorized posts, or `STALE_REVISION` with
an empty body. A GraphQL 200 with `errors` is not success. `complete=false` denies
cache reuse. Never put OAuth bearer, blocked lists, keywords or other private settings
in a revision, URL, analytics log or public stream.

## Implementation split

**Provider / Fedizen operator** owns: resolver and durable revision/validator
generation, authorization and audience evaluation, mutation integration,
federation-derived delete/visibility updates, transaction/race rules and two-owner
isolation tests. Before deciding between feed-wide epochs and window validators,
measure fanout cost for authors with many followers and a large number of posts.

**Atlas** owns: an OFF-by-default capability-negotiated client (never assume the API
exists), strict response parser with bounded fields and exact owner/grant binding,
fenced epoch-based query and IndexedDB invalidation across tabs, page-window
validation before reuse, negative tests for unavailable revisions, and request-budget
metrics. No optimistic cache render on mere `revision` equality unless completeness
and scope are established. Atlas must keep existing first-page fail-closed behavior
until full provider acceptance.

**Rollout order:** provider isolated fixture → two consenting real Fedizen accounts →
protected staging with app/server flag OFF → explicit opt-in for a disposable
cohort → cross-process/cross-browser fault tests → measured wider rollout. Do not
merge/enable the client adapter merely because GraphQL introspection shows the field.

## Mandatory acceptance matrix

| Mutation/failure | Expected provider result and Atlas behavior |
| --- | --- |
| Two owners block/mute different actors/instances | Different owner-bound revisions; no cross-owner cached body |
| Owner changes filter/keyword/circle/follow | Relevant page(s) invalidated, including older cursors |
| Remote author deletes/edits or changes post audience | Previously cached older page cannot remain certified |
| Recipient permission removed; group membership revoked | Old page and hydrated detail/quoted representation rejected |
| Remote federation delete arrives delayed/out of order | No false complete snapshot; proven recovery after ingest |
| OAuth consent rotated/revoked on another process | Old grant cannot certify a new revision; all client tabs fenced |
| Change races with page/cursor validation | Either consistent old read before commit, consistent new read, or typed stale |
| Missing mutation source, malformed token, GraphQL partial errors | Incomplete/denied, never `CURRENT` |
| Provider 429/503, network loss, leader switch/restart | Bounded failure with no stale personalized cache authorization |
| 2 Railway/Bonfire workers and Postgres restart | Durable revision ordering, no missed invalidation |
| High-follower/high-arrival/long cursor feed | Bounded indexed work, p95 latency, read rate, and no unbounded fanout |

## Performance and operational sign-off

Capture the base/candidate p50/p95 Home cold first-safe-paint, older-window validation
latency, provider REST/GraphQL request counts and 429, Atlas admission refusals,
coalescing, invalidation frequency, DB write amplification, and estimated aggregate
cost across concurrent Atlas users. Preserve the shared 54/minute Fedizen REST
headroom; any new provider validation endpoint needs its own fair and explicit
capacity plan. Test paused tab, network restore, multiple browsers and replicas.

**Do not infer coverage from** Mastodon block/mute pagination, first-page overlap,
regular notifications, the existing `viewerModeration.revision`, current OAuth
grant generation, durable-stream reconnect replay, or successful synthetic CI.

### References

- Mastodon home timeline & pagination: https://docs.joinmastodon.org/methods/timelines/
- Mastodon streaming semantics: https://docs.joinmastodon.org/methods/streaming/
- Bonfire native moderation scope: https://docs.bonfirenetworks.org/moderation.html
- Repo: `docs/FEDIZEN_NATIVE_MODERATION_API.md`, `docs/ATLAS_PHASE8_HOME_PROVIDER_AUTHORITY_20261130.md`

### Phase 11 inactive Atlas adapter (PR #347)

`src/lib/fedizen-window-revision.ts` implements a strict **metadata-only**
decision parser for this proposed schema. `src/lib/fedizen-window-revision.server.ts`
would call the fixed GraphQL query through the existing rate-budgeted
Bonfire transport **only** if both flags are explicitly `verified`:

- `ATLAS_FEDIZEN_WINDOW_REVISIONS` (operator confirmed deployed contract)
- `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS` (owner grant checks before and after)

A successful response does not itself supply or display a cached post. Only
`CURRENT`, `complete:true`, `unchanged:true`, the same canonical
Fedizen viewer handle, exact previous `validatedWindow`, identical
`revision` and correct `scope` yield `reuse` metadata. A newer/stale
revision instructs `refresh`, without returning any old body.
Partial GraphQL errors, unknown fields, mismatched owner, malformed token,
missing feed-wide coverage, 429/503 and DB grant disagreement all deny reuse.

The stored window's `atlasOwnerId` and `grantGeneration` MUST be bound to
an authenticated Atlas session and verified durable connection; the
internal adapter refuses cross-owner or cross-generation candidates.
The initial implementation has **no UI/disk integration or provider
deployment**. It cannot certify older pages until Fedizen implements the
contract (including mutation ledger, transaction ordering and two-owner
tests). Keep this capability entirely OFF for actual users.
