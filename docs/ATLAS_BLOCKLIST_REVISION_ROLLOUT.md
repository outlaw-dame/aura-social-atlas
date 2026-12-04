# Atlas atomic blocklist revision boundary

Status: candidate only, outside executable migrations. Do not apply to a live database or enable a runtime rollout flag as part of this PR.

The existing owner-scoped service table is the single source of truth. The service-only SECURITY INVOKER RPC reads at most 10,001 records in one MVCC snapshot, returns NULL for overflow, computes a SHA-256 revision over the owner UUID and canonical sorted domain array, and omits domains when the supplied revision matches. An unchanged response is only an instruction to reuse the exact corresponding owner snapshot; never treat it as an empty blocklist. No new table, publication, token, trigger or dependency.

The content revision is a set digest, not a monotonic event sequence. A change A→B→A can yield the original A revision. It certifies the observed set at the SQL statement snapshot, not later response delivery or concurrent write ordering. Its CPU cost is still bounded O(n) for the owner's list; it avoids multi-page network reads and repeated response payloads, not all database work.

## Acceptance and integration
- Run the isolated PostgreSQL workflow; test owner isolation, unchanged responses, concurrent uncommitted writes and rollback, exact cap/overflow, and denied browser roles.
- Verify production backup/restore, schema permissions, deployed PostgreSQL function availability and query plans before promoting the candidate into the executable migration sequence.
- Integrate an explicitly enabled, bounded per-owner conditional cache in the existing policy reader. On mismatch, timeout, unknown revision, malformed or oversized response, fail closed. No fallback to unverified paginated data while verified mode is enabled. Preserve the canonical owner-grant fences and do not persist positive permissions.
- Serialize writes/limit enforcement separately. A concurrent write can still commit after a read snapshot; a content digest alone cannot prove publication freshness.
- Use the existing private owner stream for invalidation hints; eventual delivery across replicas and lost-event recovery need a canonical revision check, not a transport assertion.
- Measure cold and warm response latency, bytes transferred, and database plans on representative 0/100/1000/10000 domain lists. Do not report a measured improvement until acceptance evidence exists.
- Native Fedizen moderation, Atlas keyword rule revisions, authoritative content edits, and distributed publication fencing remain separate gates.

References: Supabase database functions and Data API grants; existing service-role blocklist table and owner-grant acceptance workflows. No runtime or schema changes are activated by this candidate.
