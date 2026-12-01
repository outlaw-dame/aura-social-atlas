# Phase 18 — Committed private Broadcast for Atlas cross-replica live revocation

**2026-12-01 | PR #373, release gates #325 and #344 OPEN.**
**Two rollout flags OFF. Staging migration UNAPPLIED until reviewed acceptance.**

## Threat and source-of-truth boundary

An Atlas web replica can hold a cached Fedizen bearer or live socket when
another replica commits disconnect or reconsent. The canonical
`atlas_fedizen_grant_matches` PostgreSQL function already checks the owner,
full SHA-256 bearer and consent generation before private data can be
published when `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified`. An idle socket
may still occupy resources while it has no fresh event to witness.

We add a **best-effort wake-up**, not a new authorization authority. The
owner connection row remains canonical. Even if private Broadcast is delayed
or unavailable, the existing per-event/per-chunk SQL checks are mandatory;
no positive consent results are cached between events.

## Privacy-driven architecture revision

The first draft proposed a token-free table published via Supabase
**Postgres Changes**. Security review found that PostgreSQL DELETE events
on the Postgres Changes channel are not subject to row-level security in
the way that SELECT/UPDATE events are. Even a UUID-only DELETE can expose
a user's account identifier or consent timing. **That architecture was
rejected and replaced before rollout.** The final design contains NO
signal table, NO `supabase_realtime` publication alteration, and
NEVER publishes `fedizen_connections`.

The reviewed migration
`supabase/migrations/20261201233000_atlas_live_owner_grant_signals.sql`
now defines a **narrowly scoped `SECURITY DEFINER`** AFTER UPDATE/DELETE
trigger on the canonical owner-row table. Inside the **same grant transaction**, it
calls the existing Supabase `realtime.send` with `private=true`
on exactly one fixed topic `atlas-server-owner-grant-changes`.

The application-defined payload has exactly two nonsecret UUID strings:
`owner_id` and `previous_generation`. Supabase's actual
`realtime.send` additionally injects a freshly generated message
`id` UUID. There are **no** access tokens, bearer hashes, account
handles, social posts, or session identifiers. INSERT does not broadcast;
only previously issued consent is retired. Unexpected bearer replacement
also signals the old generation.

**Crucial failover behavior verified against the live Supabase function
definition:** `realtime.send` CATCHES message insertion errors, reports
`WarnSendingBroadcastMessage` and returns normally. This may happen if
today's Realtime-managed daily partition has not yet been created by
an attached WebSocket client. A grant mutation can therefore commit
**without any Broadcast**. When the message does insert, it participates
in the canonical grant transaction and cannot become visible before
the transaction commits. Neither event availability nor near-instant
delivery is guaranteed. SQL authorization witnesses must independently
deny old bearer/generation usage.

The trigger is explicitly owned by the trusted `postgres` role,
has an **empty `search_path`**, no arguments or dynamic SQL, a fixed
private topic, no access-token body, and EXECUTE revoked for every
browser-facing role. This is a justified exception to the usual
SECURITY INVOKER preference: the Supabase account-deletion actor
`supabase_auth_admin` has **no Realtime schema USAGE** on the actual
staging database. An invoker trigger would error when
`auth.users` deletion cascades to `fedizen_connections`, making user
account deletion fail. The disposable integration test impersonates
that restricted Auth actor, deletes `auth.users`, and verifies the
grant cascade and private signal execute successfully.

`realtime.messages` is Supabase-managed, partitioned and RLS-enabled.
The migration installs **RESTRICTIVE SELECT and INSERT policies for
anon and authenticated** on the exact owner-grant topic (including
Realtime's `realtime:` prefix form). Supabase Realtime can authorize a
private-channel join on *either* read or write permission: restricting
both prevents a future broad client-policy change from allowing a
browser to receive **or forge** a server-only retirement. The disposable
PostgreSQL test installs simulated future permissive SELECT/INSERT
policies and proves both access paths remain denied. The Nitro backend uses the
existing service-role Supabase client, which can execute
`realtime.send`, read Realtime messages and bypass RLS, as confirmed
by read-only inspection of the connected Atlas staging Supabase database.
These facts **do not yet prove the actual Realtime authorization handshake
or event delivery on two Railway replicas.**

The trigger attempts at most one message per consent UPDATE/DELETE,
with no extra PostgreSQL queries on each private post, hub or chunk solely
for Broadcast. Actual Supabase retains successful Realtime Broadcast
messages for about three days using managed partitions; Atlas creates
no per-owner history and adds no Redis. The trigger writes no durable
authorization journal and cannot attest to delivery.

## Server consumer

`src/lib/live-owner-grant-signal.server.ts` opens one private Broadcast
subscription per Nitro server process, **not per user, tab, hub or device**.
The internal strict parser accepts only
`{ event: "retire", payload: { owner_id: UUID, previous_generation: UUID, id: UUID } }`
and rejects other event shapes, malformed IDs and legacy raw Postgres
Changes events. Optional module listeners are capped at eight. An
old-generation notification retires only that generation's local
WebSocket/SSE and Durable Stream hub, immediately aborting live readers;
owner B and a **new** consent for owner A are not affected by late messages.

Subscriber failures and Realtime reconnects use capped exponential backoff
(2s, 5s, 15s, 30s, 60s, small jitter), with one active channel per process
and no expanding owner registry. A lost hint is not permission; SQL
verification remains the deciding authority on every private event/chunk.

The signal subscriber requires **BOTH** flags:

- `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified`
- `ATLAS_FEDIZEN_LIVE_REVOCATION_SIGNAL=enabled`

Neither flag is configured in Railway staging. The code also works when
both flags are OFF, without opening a Broadcast channel.

## Evidence and required acceptance

The disposable PostgreSQL CI test runs the exact SQL migration against
two independent SQL connections, with a local `realtime.send` emulation
that adds Supabase's generated message ID and **swallows message insertion
failures** exactly as the installed live Supabase function does. It verifies
private flag/topic, two application-defined UUIDs plus server-generated
ID, canonical old generation, pinned postgres-owner and limited definer trigger, restrictive read/write
RLS policies, service-role-only EXECUTE grant, restricted Auth-admin
account-deletion cascade, rollback semantics, owner B isolation, same-bearer reconsent, bearer replacement and atomic grant
DELETE. It also proves that a deliberately failed Realtime insert can
coexist with a successfully committed grant change. This test **does not**
emulate Realtime WebSocket delivery or authorization; actual Supabase
and two Railway replicas are separately required.

Before deployment/operator acceptance:

1. Independently review the migration's Realtime RLS policy, trigger
   permissions, no `fedizen_connections` publication, and any
   Supabase-managed policy or platform upgrade compatibility.
2. Validate and apply the exact versioned migration through an
   operator-approved staging change. Check the actual trigger, policy,
   RLS, ACL and that the Realtime private channel requires valid
   backend credentials and rejects anonymous/authenticated clients.
3. Create a **second consenting Atlas Auth/Fedizen test account**.
   Staging currently has only one Atlas Auth account and one linked grant.
   Configure TWO real Railway web replicas, observing exact SHA and
   connectivity; no fabricated or automatically enrolled identities.
4. Measure actual private Broadcast receipt, latency p50/p95/p99,
   dropped/duplicate/out-of-order events, app reconnects, Realtime
   disconnect/recovery, canonical database RPC costs, connection
   memory/CPU and Fedizen provider 429/503 behavior.
5. Exercise old bearer vs new consent (including same bearer), delayed
   earlier events, another owner B, process restart, OAuth issuer
   timeout/failure, SQL outage, client abort, and signed-out long-lived
   browser sessions.
6. Obtain an independent security review and close the still-open
   owner SQL-to-network-byte linearizability / private-endpoint coverage
   issue #325, and the separate provider authoritative historical
   content-revision issue #344, before declaring production safe.

**A committed Broadcast is not a linearizable network-byte delivery
lease.** The final SQL witness can succeed shortly before another replica
commits withdrawal, so protected data may still be in-flight in that
interval. This PR cannot close #325 or #344 and must not enable signup.


## Phase 18b — Joining and recovery hardening (2026-12-01)

The original optional subscriber could remain indefinitely in `starting` if
the Supabase client factory never resolved or in `channel` if Realtime
never delivered `SUBSCRIBED`/an error. This meant a silent Realtime outage
might hold the replica's only subscription without retrying.

- A **15-second absolute join deadline** starts before importing the client.
  It also covers `subscribe()` receiving no acknowledgment; both are
  considered failure. On success `SUBSCRIBED` disarms the deadline.
- Each join has a monotonic local serial. Timed-out, errored, reset or
  already-closed joins cannot register a new channel or emit a late
  owner-retirement callback. A delayed `removeChannel()` completion
  cannot schedule a reconnect after reset/newer join.
- Retries have the existing bounded 2/5/15/30/60-second exponential
  spacing and jitter. Exactly one local subscriber is attempted at once;
  SDK removal completes before scheduling the next attempt, preventing
  a runaway accumulation of WebSocket channels. If SDK removal itself
  hangs, the subscriber stays unavailable rather than start unbounded
  duplicates; canonical per-event/per-chunk SQL verification still
  governs all private delivery.
- Failed SDK channels enter an explicit `closing` state. Repeated
  `ensureLiveOwnerGrantSignal()` calls from other tabs cannot create a
  replacement subscription before the previous channel's removal settles.
  Removal rejection releases this state and enters capped backoff; a hung
  removal leaves notifications unavailable without accumulating channels.
- A small server-only `liveOwnerSignalState()` reports only
  `disabled`/`idle`/`connecting`/`subscribed`/`closing`/`retrying`
  and the bounded retry counter. It contains **no owner IDs, tokens, grant
  generations or private content** and is not exposed via an HTTP route.
- Deterministic tests cover the silent join, late Supabase client promise,
  late event, timeout after idle, a valid subscribed channel surviving
  the deadline, late channel-cleanup callback, and independent owner
  isolation.

**Staging DB checkpoint:** the exact PR #373 migration was applied through
Supabase's migration facility as `atlas_live_owner_grant_broadcast_20261201`
on 2026-12-01. Read-only inspection confirmed its pinned `postgres`
function owner, enabled trigger, two restrictive policies, unchanged
canonical connection count, RLS enabled and no
`fedizen_connections` publication. **The two rollout flags remain OFF.**
This is database migration acceptance, not real private WebSocket delivery,
latency, two-owner/two-replica acceptance or production certification.
