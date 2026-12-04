# Conditional moderation cache

Depends on the atomic blocklist SQL candidate in #420. Runtime remains disabled unless ATLAS_ATOMIC_BLOCKLIST_READ=verified. Do not enable until that candidate is reviewed, applied under the migration rollout process, and tested on staging.

Every conditional read calls the canonical service-only RPC with the authenticated owner's last revision. A successful unchanged response may reuse only the exact stored owner snapshot. No browser or shared public cache contains this policy. Entries are bounded to 128 owners and an estimated 8 MiB; 128 active requests maximum; same-owner reads coalesce; local invalidation fences late responses; evidence expires for publication after 30 seconds. RPC errors, malformed responses, missing revision, and capacity failures never fall back to a paginated list when verified mode is enabled.

This is not an authorization lease. It does not certify remote changes after the database statement, delivery of moderation events across replicas, Fedizen native moderation, or serialized blocklist writes. The current owner-grant and REST moderation fences remain mandatory. Next acceptance: provider contract, database rollout, two-process policy invalidation, and measured cold/warm load tests. No production or staging flag is modified here.
