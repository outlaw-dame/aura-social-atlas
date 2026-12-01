# Phase 18 — Cross-replica live grant retirement signal (owner-authoritative, opt-in)

**2026-12-01. Status: implementation and disposable SQL acceptance only. Production
owner authorization issue #325 and Fedizen revision issue #344 remain OPEN.**

## Threat and key decision

Atlas has per-process live hubs, WebSocket/SSE upstreams and 15-second
Supabase connection caches. When replica A commits owner-grant withdrawal,
replica B might retain an old socket. The canonical SQL witness introduced in
#371 refuses the **next private event/chunk** in verified mode, but a quiet
socket may stay open until activity or a later retry.

Atlas Railway currently has **no shared Redis service**. Requiring Redis for
revocation would introduce a second authority and an avoidable infrastructure
dependency. Supabase already owns the canonical PostgreSQL grant row.
**Postgres Changes is used solely as an optional low-latency wake-up hint.**
It never replaces the existing canonical indexed SQL witness.

## SQL contract and security properties

Migration `20261201233000_atlas_live_owner_grant_signals.sql`:

- Adds `public.atlas_live_owner_grant_signals`: only `owner_id` UUID,
  `consent_generation` UUID and fresh random `event_nonce` UUID. **No
  bearer, hash, account handle, client secret, private posts or body data.**
- At most one row per **connected** owner (unique owner key). Its FK to the
  canonical `fedizen_connections` row is `ON DELETE CASCADE`, so a
  successful canonical grant DELETE transaction atomically removes its
  signal. Retired accounts cannot leave an unbounded event-history table.
- A security-invoker AFTER INSERT/UPDATE trigger upserts the bounded row,
  rotating `event_nonce` whenever consent generation or bearer changes.
  The composite PK `(owner_id, consent_generation)` ensures the **old**
  generation can be parsed from UPDATE/DELETE replica identity keys.
- RLS enabled with **no anonymous or authenticated policy**;
  `service_role` alone has SELECT/DML. The `supabase_realtime`
  publication includes the token-free signal table, **not**
  `fedizen_connections`. Signal publication adds no new browser-facing
  authorization API.
- No network or remote OAuth RPC is performed by the trigger. Invalid
  signal rows prevent a successful grant mutation rather than silently
  separating canonical authority and its publication hint.

The new disposable PostgreSQL integration script verifies backfill,
replacement/reconsent, unchanged bearer with fresh generation, unexpected
bearer replacement without generation rotation, two independent DB sessions,
service-only ACL, RLS, trigger invoker mode, one-row bound, unchanged owner B,
publication membership and atomic deletion.

## Runtime consumer

- **Two flags are required**, neither configured in Railway staging:
  `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS=verified` **and**
  `ATLAS_FEDIZEN_LIVE_REVOCATION_SIGNAL=enabled`. A flag alone
  never opens a Supabase Realtime channel.
- One server-only Realtime subscription per Nitro worker, shared by
  all its active user streams. No per-user WebSocket, Redis, per-status scan,
  trigger log stream or background full-account polling.
- UPDATE/DELETE events must include valid `old.owner_id` and
  `old.consent_generation` UUIDs. INSERT events are ignored. A signal
  cancels only an active live stream/hub pinned to that **previous**
  consent generation. If a delayed signal arrives after the user reconnects
  under a new generation (even with the SAME bearer), it must **not**
  terminate the renewed stream. Other owners are isolated.
- One optional subscription, bounded observer count and exponential
  reconnect backoff (2, 5, 15, 30, 60 seconds + jitter). Missing migration,
  disconnected Realtime, malformed payload, callback failure and process
  restart cannot turn a missing hint into authorization. **Per-event and
  per-chunk canonical SQL checks remain mandatory in verified mode.**
- The signal is **not a linearizable lease, not an exactly-once delivery
  channel, not an instant Supabase JWT logout signal**, and not Fedizen's
  content moderation/audience revision source.

## Acceptance and rollout blockers

1. Exact-head TypeScript, Atlas/Device Lab builds, security suites, gateway,
   disposable PostgreSQL migration and CodeQL must pass; security source
   review must resolve every finding. Do not merge if these are not green.
2. Before migrating the actual Supabase staging project: verify its table
   ownership, publication ACLs and read/write policies. Apply the exact
   reviewed migration in staging, then read back ACL, FK, trigger, publication
   membership, bounded row count and Postgres Changes health. NEVER publish
   the token-bearing connection table.
3. Provision a **second consented Atlas Auth/Fedizen test account**, because
   the connected staging project was independently observed to have only
   one of each. Run two **real** Railway web replicas and record exact image
   SHA, service health, Realtime subscription, events, latency and owner B.
4. Explicitly test one replica disconnecting while another holds an old
   socket, replacement with the same bearer, old notification arriving
   after new consent, failed OAuth issuer, Realtime disconnected/delayed,
   WebSocket reconnect, SQL outage, malicious payload, 15s cache and
   process restart. Observe every private event is still SQL-authorized.
5. Measure PostgreSQL trigger write amplification, WAL/Realtime throughput,
   WebSocket count per worker, signal lag p50/p95/p99 and drop rate, Fedizen
   429/503 and Atlas authorization DB calls. Validate with a bounded staging
   user pool before activating any signal flag.
6. **Still not solved:** owner grant SQL-to-HTTP-byte transactional
   linearizability, long-lived browser session 15s confirmation window,
   complete personal endpoint coverage and provider's authoritative
   older-window edit/delete/audience/moderation changes (#344).
   Independent production security certification remains required.

**No publication or signature event is proof of current authorization.**
Never flip these flags based solely on successful synthetic tests.
