# Atlas production P0 authority and drift audit — 2026-12-01

**Canonical runtime:** `outlaw-dame/aura-social-atlas` GitHub `main` -> Railway
TanStack Start / Nitro Node, with Atlas Supabase Auth/SQL project
`nprmdytcoqiribpwedjc` (staging). Fedizen/Bonfire at `fedizen.net`
is the ONLY social graph/content, audience, permissions and moderation
authority. Public Fedify discovery is an independent, non-authoritative
service. **Lovable is retired** and must not be reintroduced, queried for
active owner grants or used to deploy Atlas.

**Starting immutable main:** `fb63be72318079e2f24ff7ce96eb741fbd4621e0`.
This document records a baseline and a proposed hardening candidate. A
PR commit or green synthetic test is not proof of live production release.

## Confirmed via connected infrastructure on December 1

| Control | Direct evidence | Verdict |
| --- | --- | --- |
| Railway staging | `atlas-web-staging`, `atlas-streams-staging`, `atlas-cloudflared-staging` online, 1/1 each, zero current service issues | Healthy SINGLE web replica, not multi-replica acceptance |
| Supabase staging ownership | One Atlas Auth user and ONE `fedizen_connections` row | Real two-consenting-owner acceptance NOT MET |
| Private Broadcast migration | `atlas_live_owner_grant_broadcast_20261201` installed; restricted Realtime SELECT+INSERT policies and trusted function; no token-bearing table publication | SQL installed; live Broadcast delivery NOT TESTED |
| Canonical owner SQL | Service-only `atlas_fedizen_grant_matches`: current digest+generation true, invalid digest/generation false in a read-only check | DB witness operates for one existing owner; not multi-replica acceptance |
| Rollout flags | Railway variable-name inspection: no `ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS`, no `ATLAS_FEDIZEN_LIVE_REVOCATION_SIGNAL` | OFF (must remain OFF until canary gates) |
| Provider historical revision | No verified provider feed-wide/window-wide version, deployed endpoint or executable host contract | BLOCKED — Fedizen operator owns #344 |
| External review | Assistant's source/PR reviews and CodeQL; no independent third-party security review evidence | BLOCKED — #325 must not close |
| Current schema security advisories | Supabase warned that leaked-password protection is disabled; no exposed owner-grant RLS policy was reported | Account-security follow-up; don't silently alter unrelated auth settings |

## Corrective code scope of this PR

A bounded shared `ownerPersonalRead()` now brackets personally authorized
Fedizen GET batches with the **same owner + bearer SHA256 + consent UUID** in
`beginOwnerReadBatch` before contacting the provider and in
`mayPublish()` after the final enrichment. It discards the ENTIRE body
on refusal, local mutation epoch change, malformed SQL, DB exception,
new same-bearer consent or disconnected grant. No token, private post,
user filter or secret is logged or returned. One batch needs **two indexed
SQL RPCs in verified mode, independent of the number of posts**. The
feature remains OFF by default, so the present staging read budget
does not incur new SQL calls.

**Covering:** Saved, liked posts, For You (including older pages), native
profile status pages, user's own moderation blocks/mutes, circle
audiences/members/feeds, pending follow requests, post source for editing,
follow/relationship state, followed hashtags/people, viewer status and
identity, local/tag timelines, notification/Home markers, polls, who
reacted, owner-backed search, Spotlight and remote-reply moderation, and
manual instance translation's verified source/response. See
`tests/private-provider-read-boundary-coverage.test.ts` for named
source contracts and a regression guard on new authenticated GETs.

A shared `connection(userId, write=true)` preflights the same canonical
owner grant **before** its non-repeatable Fedizen mutation; it never
retries an outbound POST/PUT/DELETE automatically. Mutation wrappers
outside this helper, a confirmed post-write outcome and a fully atomic
SQL-to-network-byte grant lease **still need individual review**. Do not
interpret a refused post-write grant as proof Fedizen did not perform an
already dispatched mutation.

Fresh provider reads for private bookmarks/favourites/blocks/mutes/follow
requests and profiles bypass retained Atlas process response caches.
This is NOT a content-visibility epoch spanning historical pages:
provider-side edits, deleted authors, remote moderation, audience and
follow/group changes still require a complete source-of-truth contract.
Even freshly fetched first pages CANNOT certify retained older pages.

## Drift found and corrected

- Issue #344 linked `docs/FEDIZEN_VIEWER_FEED_REVISION_CONTRACT.md` on a
  legacy security branch, but the contract did not exist on active `main`.
  The unchanged, clearly *not implemented/deployed* operator contract is
  restored into the active tree and tested as a required reference.
- The existing five owner-bound Home/notification read handlers, thread
  and native GraphQL adapters provided a genuine boundary, but many
  neighboring private endpoints did not. A future GET route that begins
  from a stored Fedizen grant must prove an explicit owner-boundary in CI.
- Old plans and snippets referencing Lovable, one-replica PR #319
  backpressure acceptance, or pending native GraphQL PR stacks are
  **historical records**, not deployment instructions. Reconfirm exact
  `main`, Railway SHA, actual feature flags and Supabase migrations each
  deployment. Never merge old stacked PRs over newer main without rebasing,
  reviewing and testing every retained change.

## Remaining mandatory production gates (DO NOT mark complete)

1. **#325 distributed grant and byte barrier:** two *real* consenting
   Atlas/Fedizen accounts, TWO independently executing Railway web replicas,
   reproducible same-bearer reconsent, remote revocation failure,
   multiple browser sessions, a deliberately delayed old bearer, process
   restart, and denial before network publication. A SQL witness before
   HTTP output is still **not atomic** with eventual network delivery.
   Security review must reason about this independently.
2. **#325 other read/write routes:** audit non-`fedizen.functions.ts`
   provider mutation wrappers and direct API paths, enforce preflight,
   post-result uncertainty as appropriate and session binding; do not
   combine or retry non-idempotent writes. Verify logout Auth's 15-second
   positive confirmation cache is within product policy (it is not
   instantaneous global sign-out).
3. **#344 actual Fedizen authoritative visibility revision:** installed
   Bonfire image digest/extension schema, durable viewer-bound feed-wide
   or scoped-window validator, complete delete/edit/audience/moderation
   coverage, transactional stale outcomes, and no historical cache
   publication on incomplete/unavailable provider checks. Must be supplied
   and accepted by Fedizen operator, not a shadow Atlas store or Fedify.
   See `docs/FEDIZEN_VIEWER_FEED_REVISION_CONTRACT.md`.
4. **Performance and cost:** measure p50/p95 first safe paint and SQL witness
   latency, RPCs per page, Fedizen 429/503, outbound common 54/min cap,
   Realtime connection count and signal p50/p95/p99/drop rate, CPU/RSS and
   relay independence. No unbounded polling, follower fanout, per-post
   SQL probes or uncontrolled retries.
5. **Independent review and exact-head CI** for all changes, protected
   two-owner acceptance and operator signoff before enabling the dual
   rollout flags. The Atlas production release remains BLOCKED. This repo
   does not independently prove the runtime state of any operator-managed
   signup fuse; confirm it in the actual deployment instead of asserting
   that a source comment or unrelated ActivityPods signup gate controls Atlas.

## Stop-ship rules

Never report '#325 closed', '#344 closed', 'production certified', 'two
accounts tested' or 'revocation linearizable' while the corresponding
evidence is absent. A healthy single Railway replica + synthetic
two-session PostgreSQL test does NOT prove multi-replica production.
Don't enable native private feed caching as if a first-page marker were a
full provider revision. Do not copy social authority into Atlas.
