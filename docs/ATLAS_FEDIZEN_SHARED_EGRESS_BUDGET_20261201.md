# Atlas / Fedizen — optional shared upstream minute budget

**Status:** rollout OFF. Source feature branch from `main` after PR #354. This is not two-account/two-replica certification.

## Why this matters

Fedizen's Bonfire REST and GraphQL endpoints each rate-limit by the requester's upstream address. Atlas currently budgets at most 54 calls/minute **per Node process** in each lane. If two Railway replicas use one egress IP, they can each consume the same 54 allowances, exceeding the 60/min provider limit. A successful CI run on a single container doesn't verify shared production capacity.

## Architecture

- One canonical row per provider API lane (`rest` and `graphql`) in **Atlas's existing control-plane PostgreSQL**, not Fedizen's social database. Contains a bounded array of recent UTC timestamps and a shared 429 cooldown. **No user ID, bearer, private content, request path or external URL is persisted.**
- Service-role-only, RLS-enabled table and `SECURITY INVOKER` RPC. A single row lock serializes concurrent slot claims across Atlas instances. Server timestamp is taken *after* lock acquisition; SQL rejects counts exceeding 54 in any moving 60-second window. Existing local pools still prioritize foreground, background and hydration, but SQL is the final egress admission authority.
- Every REST GET/status translate POST, owner REST write/media upload, authenticated GraphQL query and GraphQL mutation goes through the shared admission when `ATLAS_FEDIZEN_SHARED_BUDGET=verified` is set. A missing SQL function, invalid response, DB timeout or refused slot **does not authorize network dispatch**. The default is legacy single-replica behavior.
- Remote 429 updates the existing process cooldown and the SQL cooldown. The SQL RPC is bounded to 2.5 seconds, and there are no authorization-bearing retries. Failed dispatch may conservatively consume a shared slot; there are no unsafe global refunds.
- Synthetic two-session PostgreSQL integration in GitHub Actions asserts exactly 54 successful admissions from 80 simultaneous callers; separate GraphQL lane; service-only ACLs; RLS; invalid-input refusals and shared Retry-After.

## Rollout prerequisites

1. Verify migrations in both Atlas database environments. The staging database already has an earlier manually installed form of the same two RPCs; this migration is idempotent and is the **reviewable repository source of truth**. Check the live table shape/ACL before enabling.
2. Deploy the feature while the flag remains OFF, then enable `verified` **on every egress-sharing Railway replica** together; mixed local/shared admission silently breaks the global safety property. Verify provider egress IP grouping; if replicas use different upstream IPs the limiter conservatively limits both together, which is safe but may waste capacity.
3. Run 2 actual consented test accounts on 2 replicas; observe 429s and safe-content p50/p95, REST vs GraphQL claims, cancellation loss, DB failure and restart/reconnect. Test operator-initiated flag rollback. **Do not treat synthetic tests as certification.**
4. Resolve #325's separate stale cached bearer/SQL witness-to-HTTP publication gap, and #344's provider-wide older-content revision. The shared budget is a performance/scalability control, not a permission witness.

## Operational tradeoffs

Atomic SQL claim is one small indexed row lock + a Supabase RPC per Fedizen outbound request in verified mode. At 54/min/lane the payload is bounded, but p95 database-network latency directly affects the feed. SQL outage deliberately refuses traffic (rather than overrunning Fedizen); it must be measured under two processes before enabling. One operator can leave the flag OFF on a single-replica staging service while validating all other merged features.

## Two-replica browser evidence (staging only)

After reviewing and deploying the evidence code, confirm the class-aligned shared
budget migration is applied to the staging database. Start on **one** web replica.
For a bounded canary set `ATLAS_STAGING_BUDGET_EVIDENCE=on` and
`ATLAS_FEDIZEN_SHARED_BUDGET=verified` on the staging web service, verify healthy
single-replica Following behavior, then temporarily scale to two. Verify other
services that send Fedizen traffic participate in the same budget before
interpreting a total as an environment-wide cap. Do not scale if the flag,
database, or rollback timer is unverified. No production flags or traffic tests.

With the two consented browsers, use the Network panel for one normal refresh
of Following per browser. Keep only the timestamp, code/deployment, response
status, the two response headers below, and whether the correct feed rendered.
Do not export a HAR, cookies, authorization headers, account identifiers, full
server-function URLs, or response bodies. Stop if errors persist, if feeds become
blank, or if the test would need more than a few normal navigations.

- `x-atlas-staging-process`: an opaque process-start label. Different labels
  during the same stable two-replica deployment, with no restarts, demonstrate
  that distinct processes served the observed responses. Exact Railway replica
  identity, if needed, must be corroborated with platform metadata.
- `x-atlas-staging-budget`: for REST and GraphQL, counts of admitted / deferred /
  unavailable SQL claims completed in that request before its response was
  returned. A zero can mean a cached response or later streaming/background
  work. Counts are not a browser latency metric or proof that every permit
  became a network dispatch. Responses carrying evidence are not cacheable.

Require distinct labels and at least one completed claim on each to record
live participation. Use time-bounded aggregate database observations and
existing synthetic multi-session tests for budget-cap evidence. Do not try
to saturate Fedizen. Roll back to one web replica and verify the live count
**before** turning the limiter off. Then return the temporary flags to their
previous settings and confirm the headers are gone on an eligible route.
