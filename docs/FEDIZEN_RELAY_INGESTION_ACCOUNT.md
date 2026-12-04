# Dedicated Fedizen relay ingestion account — acceptance plan

Owner decision: evaluate a dedicated Fedizen account following FediBuzz's ordinary followable tag/instance actors, alongside Atlas's existing per-user hashtag-follow behavior. No fake engagement, bulk likes, boosts or replies. The account is for ingestion, clearly described as automated. The separate discovery gateway stays read-only and retains independent reach; the optional native Bonfire extension remains a future server-level path, not required for this experiment.

## Existing implementation
src/lib/fedibuzz.ts derives exact supported tag actor handles. setTagFollow uses the user's own authenticated native tag follow and best-effort FediBuzz follow, and syncTagRelays handles missing subscriptions. The follow path checks WebFinger and the owner write witness; additionally verify the provider lookup account matches the relay actor and handle before mutation. Neither a 2xx follow nor a pending follow request proves delivery.

Upstream references:
- https://github.com/astro/buzzrelay (follow-only ActivityPub relay)
- https://relay.fedi.buzz/ (live relay service)
- https://docs.bonfirenetworks.org/federation.html (Bonfire incoming Announce and Follow)
- https://docs.bonfirenetworks.org/remote-interactions.html (remote interaction workflows)
- https://docs.joinmastodon.org/methods/search/ (Mastodon resolve semantics, not proof of Bonfire compatibility)
- discovery-gateway/PHASE2_BONFIRE_BRIDGE.md and docs/ATLAS_RELAY_INTERACTIONS.md (separate native/Atlas routes)

## Small controlled staging acceptance
1. Operator explicitly creates a dedicated ordinary Fedizen account, not a global administrator, with separate credentials, an automated-account profile and revocable consent. Never store bearer in source, logs or browser-wide state. Do not follow this ingestion account from all Atlas accounts.
2. Select one low-volume tag or instance with the host operator's agreement. Verify canonical FediBuzz actor/WebFinger, follow it from the ingestion account and verify accepted relationship, not merely requested. A user-follow is a social graph entry for this account only.
3. Observe a newly delivered public Announce in the ingestion account and verify the original canonical object URI, actor URI, public visibility and Fedizen-local original status ID. Do not use boost-wrapper ID. Observe without artificial engagement.
4. Using a separately consented ordinary reader who does not follow the relay or ingestion account, verify the same original can be read under the reader's own grant by exact known status or search with resolve=false. A gateway or ingestion-account result is not proof of reader access. Verify native visibility and complete owner moderation, including another reader who blocks the actor/instance. Never transfer ingestion-account cookies, tokens or private payloads to readers.
5. Test normal reader-initiated actions through existing Fedizen routes, on consented test objects, including reply, like/unlike, boost/undo, save/unsave, and follow/unfollow where supported. Verify original author, origin delivery, identities, no duplicate engagement and rollback of test actions. No automatic actions by the ingestion account.
6. Measure inbound load, shared provider request budget, delay, duplicate objects, deletes/updates, unfollow and blocked-instance behavior. Stop if provider moderation, rate limits or original-object identity cannot be confirmed. Scale only by explicitly approved bounded subscriptions; no whole-network catchall, repeated scans or user-policy bypass.

## Alternatives to evaluate
- Existing known-object resolution (#422) is complementary, and never imports objects. Exact URI search with resolve=false may fail even if the object exists, depending on provider search visibility.
- Bonfire remote-interaction / search-import capability may allow explicit on-demand ingestion, but verify the actual installed Fedizen revision, supported endpoint and authorization/SSRF/visibility contract before enabling it. Do not assume Mastodon's resolve=true is implemented. Upstream source inspected 2026-12-04: https://github.com/bonfire-networks/bonfire_search/blob/main/lib/api/graphql_masto_adapter.ex documents resolve but search/2 constructs search_opts from limit, offset and current_user only, and delegates status search to Social adapter. Therefore neither resolve=true import nor resolve=false no-import behavior is established by this API parameter; trace the delegated implementation at the installed dependency pin and prove behavior in a disposable or authorized staging test. This observation is upstream main, not proof of the deployed Fedizen version.
- Native relay extension requires separate provider build and operator rollout. Do not install or modify Fedizen merely to test the ordinary-account approach.

No account has been created, subscription initiated, secret obtained, provider flag changed or live acceptance performed by this document. Account creation and host-controlled acceptance are still required.
