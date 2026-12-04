# Strict discovery moderation rollout

## Scope
Spotlight and independent relay discovery already use owner-scoped policy and provenance. Recent Articles and Voices to Know use the same shared hook and verified source adapters with a gated strict mode. The existing public signed-out experience is retained. Signed-in strict mode never falls back to the legacy behavior on a missing, incomplete, or failed owner-policy read. Relay mode is always strict.

## Activation
Keep `VITE_ATLAS_STRICT_DISCOVERY_MODERATION` unset (default off) until the Fedizen provider's owner-authorized native moderation contract is deployed and independently verified, including native keyword semantics and complete instance blocks, account aliases, and relationships. The current provider does not satisfy this contract. A staging build with the flag set to `enabled` must pass two-owner and two-replica testing, including revocation, moderation changes, error recovery, and same-ID hostile records. Do not enable the gateway frontend or production signup based on this change.

Existing legacy article and creator filtering remains active when the flag is off; it is not certified as complete provider moderation. The creator's canonical actor ID comes from the existing public activity verification; missing or conflicting actor evidence is withheld under strict mode. Cross-host aliases remain withheld until an authoritative mapping is verified. No new per-candidate network lookups or owner data in public caches.

## Acceptance
- Signed out: existing public browsing, no owner policy disclosure.
- Signed in: complete verified policy; account/domain blocks, coauthor blocks, keyword and semantic outcomes, pending and failed policy reads, account changes and revocation.
- No duplicated content-filter decisions for ambiguous candidate IDs.
- Article reader closes/hides if its current record ceases to be eligible; phone and desktop actions resolve against the verified current owner.
- Creator public activity remains rolling 45 days and bounded; activity/follow failures do not reuse stale results.
- Test exact deployment and provider contract before enabling, measure request and semantic budgets, and document results. A legacy-mode rollback requires explicit operator decision; never automatically relax strict mode after a failed read.
