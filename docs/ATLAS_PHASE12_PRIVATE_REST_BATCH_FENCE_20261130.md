# Phase 12: owner-authoritative private REST batch publication

**30 Nov 2026 · Candidate, OFF with durable witness flag; NOT certified or deployed.**
**Stack:** #345 → #346 → #347 → this Phase 12.

## Purpose

Phase 10 captured PostgreSQL grant authority around the first REST Home and
thread requests. Atlas still issued older Home, Home Latest, Saved, Local,
Circle and Messages from a `tokenFor` connection cached in one Railway
process for up to 15 seconds. A disconnect or grant rotation on another
worker might leave that bearer in use. After an external block, moderation
change or delete, a short-lived server microcache could likewise return an
older personalized timeline without asking Fedizen.

This phase extends the **same existing** grant/epoch witness to these six
endpoint families, rather than creating a second account permission store.

## Implemented

- `authorizedOwnerReadBatch` in `durable-owner-grant.server.ts` captures
  one local account read epoch and one current owner+token+consent generation
  per *batch*, before any provider GET. It checks the current SQL grant
  again before publishing and rechecks the same-process read epoch **after**
  the awaited SQL call. An unavailable/withdrawn grant yields no old body.
- Endpoints: `getFedizenHomePage`, `getFedizenHomeLatest`,
  `getFedizenSaved`, `getFedizenLocal`, `getCircleFeed`, and
  `getFedizenMessages`. Their session subject remains Supabase-authenticated
  `context.userId`; the browser's expected user ID is a stale-session
  detector only and never selects a database row.
- Older Home pages, Saved and Circle calls request `freshProvider:true`.
  Local pages also request a fresh provider response, whether or not its
  optional first-page digest matches. No revision token is fabricated;
  public views still honor the actual signed-in viewer's provider filters.
- Definitive Home/notification 401/403 continues to dominate a concurrent
  200, and unauthorized or transient-failure paths return zero private
  bodies. The existing 54/min shared REST admission, singleflight and
  provider 429 backoff are preserved. No extra provider request is issued
  merely for an owner SQL check.

## Regression matrix

`tests/owner-read-batch-authority.test.ts` verifies: a 20-post batch uses
ONE preflight and ONE postflight (not 20); rejected authority never dispatches;
different owner cannot borrow a credential witness; revocation during a
provider batch; local mutation both during provider work and during awaited
SQL confirmation; same-bearer local disconnect/reconnect; all six endpoint
source boundaries and fresh older-page requests.

The new durable witness SQL and its real PostgreSQL ACL tests remain in
Phase 10. The above tests are controlled deterministic fault simulations,
**not** real live two-account multi-Railway certification.

## Performance and failure behavior

In legacy/off mode, no new PostgreSQL roundtrip is made, but local epoch
fences still run. With
`ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified`, one indexed preflight
owner-row read and one indexed postflight boolean RPC are made per authorized
batch; there is **no** per-status SQL scan. The additional SQL latency must
be measured at p50/p95 and cost budgeted under concurrent scroll and poll.
A 429, outage, missing migration or failed witness refuses content; there
are no automatic retries of mutations and no unbounded account-wide query.

## Remaining release gates

- This phase does not cover native Bonfire GraphQL, live hub, For You,
  grouped notifications, notifications tabs, profile/search/group-management
  paths, compose or every other private transport. Audit separately;
  **issue #325 remains open**.
- A point-in-time SQL witness can be invalidated immediately after it
  returns; it is **not** a transactional lock against concurrent disconnect.
  A durable transport/session lease or equivalent complete strategy with
  multi-replica fault acceptance is still needed.
- External blocks, edits, deleted older posts and changed audience remain
  governed by Fedizen, requiring its complete provider-issued older-window
  revision contract (**issue #344**). A current OAuth grant alone is not
  content visibility proof.
- No branch merge, database migration, feature-flag change or staging
  deployment should occur until exact-head CI, independent review and
  protected two-consenting-account acceptance are complete.

## Useful references

- `docs/ATLAS_PHASE10_DURABLE_OWNER_GRANT_20261130.md`
- `docs/FEDIZEN_VIEWER_FEED_REVISION_CONTRACT.md`
- `supabase/migrations/20261130183000_fedizen_owner_grant_witness.sql`
- `tests/postgres/fedizen-owner-grant-witness.sql`
- `src/lib/fedizen-instance-budget.ts`

## Codex P1 review correction: provider negative vs uncertain Atlas witness

Native and REST provider 401/403 responses are independent **negative**
authorization evidence: they may be propagated as a **bodyless** `expired`
or `needs-permission` even if a subsequent Atlas PostgreSQL check times
out or the owner disconnects during the provider call. The Phase 12 batch
helper now invokes a strict `bodylessProviderDenial` classifier; it NEVER
returns provider posts, conversations or notices on a failed witness.

An absent, timed-out, incomplete or changed Atlas grant witness without a
conclusive provider 401/403 is instead returned as
`authorization-unverified`, never casually `expired` and never plain
`unavailable`. Home older-page/newest-page revocation handling treats
that as a reason to evict its in-memory and device snapshots for the
current owner and epoch. A genuine upstream 429/503 with an intact Atlas
grant remains ordinary `unavailable` and is not misdiagnosed as revoked.
The two refusal classes have different UX but neither authorizes
historic private bodies. See
`tests/owner-read-batch-authority.test.ts` and
`tests/home-provider-authority.test.ts`.

This is a cache refusal, not a promise of permanent OAuth removal.
Production still requires verifying behavior of disconnected browsers,
native GraphQL and all remaining private endpoints under two workers.
