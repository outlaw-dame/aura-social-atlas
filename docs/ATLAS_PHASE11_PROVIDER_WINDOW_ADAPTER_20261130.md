# Phase 11 — Fedizen complete older-window revision adapter

**Date:** 2026-11-30 · **Status:** drafted client-side contract parser, **NOT a live provider feature**
**Stack:** Phase 9 #345 → Phase 10 #346 → Phase 11 candidate

## Authority and boundaries

Bonfire's documented feed architecture evaluates boundaries and feed queries,
but neither Mastodon `max_id` pagination nor a first-page content hash
proves a prior *older* page is still visible after external deletes, moderation
and audience changes. See [provider proposal](FEDIZEN_VIEWER_FEED_REVISION_CONTRACT.md).
The actual Fedizen instance does not have a verified deployed version of this
proposed feature; Atlas must not invent one.

This candidate introduces:

- A strict, pure parser in `src/lib/fedizen-window-revision.ts` that
  accepts a single proposed `viewerHomeWindow` metadata envelope and returns
  only `reuse | refresh | unavailable | denied`.
- A server-only adapter in `src/lib/fedizen-window-revision.server.ts`.
  No public endpoint is registered. It checks the current Atlas owner/grant
  generation and exact Fedizen handle before and after the **single** upstream
  GraphQL validation query.
- Two explicit environment flags are needed:
  `ATLAS_FEDIZEN_WINDOW_REVISIONS=verified` **and**
  `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified`. Both default OFF.
  Normal production sends **zero** requests for the proposed GraphQL field.
- Only operator-confirmed capability negotiation may enable the query on
  disposable staging. The request shares existing GraphQL admission,
  cooldown, bounded retries and fixed destination. It never accepts a
  browser-chosen host, GraphQL document or arbitrary provider URL.

## Fail-closed truth table

| Evidence | Decision |
|---|---|
| CURRENT, complete, unchanged, correct owner, exact provider window/scope/revision | metadata `reuse` |
| STALE_REVISION, or CURRENT with changed content/revision | `refresh`; old body forbidden |
| Denied or different verified Fedizen handle | `denied` |
| No full coverage, null revision, invalid window, malformed schema, partial data/errors | `unavailable` |
| DB grant changed, revoked, missing migration or inaccessible | `unavailable` |
| Feature absent or provider not yet verified by operator | `unavailable`; no outbound request |

The adapter **never returns cached post bodies**, only a conditional answer.
A future cache reader must still check the same Atlas session, per-grant
device epoch, per-window key, trusted local fence and current content
filters. A metadata "reuse" decision alone cannot authorize a stored body
belonging to another account, older window, different grant or incomplete
provider visibility scope.

## Provider implementation gate (#344)

The Fedizen operator must implement or reject the exact proposed schema and
choose **one** durable authorization mechanism: feed-wide revision covering
all older content or provider-issued page/window revision with a bounded
consistency-aware validation path. It must include privacy changes, blocked
accounts and instances, follows, circles, deletes, edits, remote ActivityPub
updates, delayed events and changes made through other clients.

A client-supplied timestamp, first-page ETag, browser digest, OAuth UUID,
GraphQL introspection result or moderation-only policy count cannot substitute.
A consistent read must reject races; missing input sources and interrupted
federation ingestion must report `INCOMPLETE`.

## Test and perf acceptance

Pure parser tests cover 15 negative verdicts, strict schema validation,
cross-owner handle mismatch, stale revision, altered window and non-current
scope. CI verifies the disabled path makes no network call.

**Not yet done:** provider implementation, an exact live provider schema
capture, real two-consenting-owner acceptance, provider-side multi-replica
restart consistency, UI/IndexedDB window reuse wiring, or measurement of the
conditional validation request against the 54/minute REST budget and
separate GraphQL budget. The client must keep its previous fail-closed
behavior and feature flags OFF until these gates pass.

## References (primary)

- https://docs.bonfirenetworks.org/feed_structure.html
- https://docs.bonfirenetworks.org/api-reference.html
- https://docs.bonfirenetworks.org/moderation.html
- https://docs.joinmastodon.org/methods/timelines/
- https://docs.joinmastodon.org/api/guidelines/
- https://docs.joinmastodon.org/api/rate-limits/
