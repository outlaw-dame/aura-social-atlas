# Atlas pull request review and merge gate

## Required for every applicable change
1. Freeze the proposed head SHA. Review the complete diff against current main, architecture, security, owner isolation, failure handling, state freshness, scalability, performance, and desktop/mobile behavior. Run or inspect the applicable behavioral, integration, and security tests. Record findings and limitations.
2. Request Codex review if available. A minimum five-minute observation window begins at the latest review-triggering event (including ready-for-review or explicit request for the current head). Never infer approval from elapsed time. Check the bot-authored review summary, commit SHA, completion state, formal reviews, inline findings, and review threads. A stale or missing review is not complete. Recheck after new commits.
3. Verify all applicable configured CI workflows on the exact head. Missing, pending, skipped where required, or failing evidence is not a pass.
4. Correct P0/P1/P2 findings before merge; correct P3 findings or document a justified deferral. Resolve threads only with evidence. Do not cancel active CI to accelerate a merge.
5. Recheck the current head, review records, mergeability and base changes immediately before merge. Use the expected head SHA for the merge operation. Where the base introduces a material change, require integrated verification. Do not override branch protection.
6. Verify main CI and the active Railway deployment. Keep live authenticated acceptance and independent production certification distinct from code-level review.
7. If a late finding appears after merge, triage current main, open a corrective PR or revert when necessary, link the original thread, and verify the correction before resolving it. Never mark a deployed defect closed solely because its PR is merged.

## Codex unavailable
Do not treat a missing review or credits assumption as evidence of unavailability. If Codex is explicitly unavailable or exhausted, or an operator confirms the fallback is appropriate, record the reason and the exact reviewed SHA. Perform a fresh complete self-review and hardening pass, with the relevant test results, findings, corrections, scope and limitations documented in the PR. All applicable CI and existing branch protections still apply. No unresolved blocking findings. Do not claim this is independent external security review. Preserve production gates requiring independent review or live acceptance. If an existing required check blocks merge, do not bypass it.

## Evidence and timing
A small sample of Atlas reviews on December 3–4, 2026 showed typical completion around one to two minutes after the initial bot summary or manual request. Several reviews completed after a merge because CI passed first. The observation window is a conservative operational rule, not a guaranteed service SLA, and is not a replacement for positive exact-head completion evidence.

## Enforcement scope
This document and AGENTS.md establish an operational policy. They do not configure branch protection, install a required check, or cryptographically attest review completion. A separate reviewed automation may enforce the evidence gate. Until then, the reviewing agent must apply it at merge time. No production authorization or release flag changes are implied.
