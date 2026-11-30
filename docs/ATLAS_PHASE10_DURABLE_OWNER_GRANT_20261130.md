# Phase 10 — durable owner-grant preflight/postflight and disconnect ordering

**Date:** 2026-11-30. **Status:** candidate implementation, OFF by default, production gate NOT certified.
**Branch:** `security/durable-owner-grant-witness-20261130`, stacked on Phase 9 PR #345. **Scope:** Atlas Bonfire client authority, not a second identity provider.

## Problem

Atlas formerly revoked at Fedizen's remote OAuth endpoint **before** deleting
its canonical `fedizen_connections` row. A slow or unreachable remote OAuth
server leaves the old row readable from another Railway worker. Its local
15-second `tokenFor` cache could also outlive another worker's committed
disconnect, and process-local SHA-256 retirement is not a shared authority.

## Implemented

1. `disconnect` fences local process readers, captures issuing-client metadata,
   atomically deletes exactly the old grant from the canonical PostgreSQL row
   via the existing service-role-only `atlas_disconnect_fedizen_grant` RPC,
   **then** attempts best-effort remote token revoke. A false CAS result means
   concurrent replacement, never permission to delete the new grant. The
   raw OAuth bearer remains out of PostgREST URL filters and logs. A failed
   remote revoke cannot restore Atlas's deleted row.
2. `durable-owner-grant.server.ts` introduces a strictly optional
   `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified` mode. A fresh, server-only
   `deviceCacheConnection(owner)` read verifies the exact token hash and
   durable `cache_generation` before an entire private Home/thread batch
   starts. A small second SQL witness RPC before publication verifies the
   same exact owner, SHA-256 grant fingerprint and consent generation without
   SELECTing/transferring the raw bearer again, preventing publication after
   an already committed removal/replacement. Unavailable DB, missing UUID, mismatched owner/hash or new
   same-bearer generation deny content. No OAuth secrets are sent to client.
3. Only Home and conversation are currently wired. One fresh owner row read
   plus one service-only point-in-time SQL boolean check per successful
   batch, never per status, with an expected latency cost to measure. Existing provider REST admission, retry limits, deletion
   tombstones and native fallback controls remain unchanged. The default
   mode performs **zero** new DB checks to permit safe opt-in.

## Deterministic tests

- Old bearer captured by Worker A then locally deleted by Worker B while
  remote Fedizen revocation fails: stale capture refused and old in-flight
  result withheld.
- Reconnect with the **same** bearer but new generation: old witness denied.
- Two different owners: no cross-user witness substitution or revocation.
- Bad/missing authority row, invalid generation and database outage: fail closed.
- Source contract verifies Home and thread preflight/postflight ordering,
  and disconnection SQL CAS precedes remote revoke.
- Real PostgreSQL atomic-delete and row-level permissions are already
  exercised by `scripts/test-fedizen-owner-migration.mjs`. The live
  independent-replica execution is **not** done merely by this fixture.

## Still unresolved — issue #325

This is **not** a transactional grant lease for every Atlas private path.
A disconnect can still commit between the final witness RPC and HTTP response
delivery; native GraphQL, grouped notifications, Search, older Home/For You/
Local pages, live hub, Saved, Circle, Tag, media/sidecar operations, and any
outbound retry before its first owner-scoped witness require explicit audit
and coverage. A fresh DB check near the dispatch boundary is not a
serializable lock against an immediate concurrent grant mutation.

Do not describe this feature as cross-process revocation certification.
Keep #325 OPEN until a complete transport/session authorization architecture
has a bounded, durable lease or equivalent provider-invariant defense,
multi-replica failure tests, and independent review.

## Production acceptance

1. Record migration/revocation RPC availability and service-only ACL in
   the exact intended Atlas environment. Never apply disposable test SQL
   to a live database.
2. Explicitly enable `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified` only in
   isolated consented staging and prove no raw token/owner data in logs.
3. Two separate worker processes, two consenting Atlas/Fedizen owners,
   slow revoke, failed revoke, connection refresh, same-bearer reconnect,
   database outage, 429, and one worker restarting. Home/thread must never
   return the old bodies on negative witness; no second owner's denial.
4. Measure additional DB query count and p50/p95 first-safe-paint. The
   shared Fedizen 54/min REST budget remains the provider egress ceiling;
   any increased local refusal must be included in service-level metrics.
5. Extend consistent grant fencing to all remaining private transport,
   GraphQL and live endpoints before releasing account-wide production.
6. Provider issue #344 (complete content/edit/moderation older-window
   revision) remains independent and is **not** implemented by this grant
   witness. Grant validity cannot certify old post visibility.

**Release:** DRAFT, UNMERGED, UNDEPLOYED. Feature OFF. Phase 9 and its
parent PRs remain required and should not be merged individually while
review/acceptance are incomplete.

## Canonical postflight SQL migration

Before enabling the feature in a separately isolated environment, apply
`supabase/migrations/20261130183000_fedizen_owner_grant_witness.sql`
**after** the existing `cache_generation` migration. The new
`public.atlas_fedizen_grant_matches(uuid,text,uuid)` is invoker-security,
service-role-only, indexed by `fedizen_connections.user_id`, and returns
only an exact boolean. It takes the SHA-256 fingerprint in a PostgREST
**RPC JSON body**, not the raw token or a URL query filter. PostgreSQL
`sha256` hashes exactly one candidate row. A missing RPC, timeout,
invalid token/generation or false response denies publication.

`tests/postgres/fedizen-owner-grant-witness.sql` runs under a disposable
CI PostgreSQL database, checking role grants, same-token new-consent
generation, wrong owner, invalid fingerprint and disconnect. The test
rolls back dummy rows. It is not a multi-Railway-worker acceptance test.

## Reviewer P2: local read-epoch race during PostgreSQL wait

A same-process block/delete/moderation write can advance the thread's local
`accountReadEpoch` after the initial `mayPublish()` succeeds but **before**
the awaited durable SQL witness returns. A still-current OAuth consent does
not prove the old thread content is still eligible. Phase 10 now uses
`mayPublishAfterDurableGrantCheck` to check the local epoch once before
the async PostgreSQL witness and **again after it returns**. Both the
root-only partial-context publication and complete thread branch use it.
The deterministic deferred test changes the local epoch while a successful
SQL check is pending; the old reply body must be withheld. This narrows
same-process replay but does not close #325's cross-replica response race.

### Home publication additionally respects local social mutations

The same moderation/visible-content race exists for a Home read that has
already fetched posts while a separate same-process mutation changes blocks,
mutes, or posts. Home now captures its `accountReadEpoch` before the read
batch and uses `mayPublishAfterDurableGrantCheck` to check that local epoch
**both before and after** the awaited owner-grant SQL RPC. It returns zero
Home or notification bodies when local social state changed during the read,
regardless of unchanged OAuth generation. No blanket extra provider GET.
