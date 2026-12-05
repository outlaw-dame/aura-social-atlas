# Discovery intelligence and local-first synchronization

Decision: preserve chronological Home and chronological sort modes. Opt-in For You and discovery may rank. Do not use likes/boosts as sole ranking objectives, use private behavior without consent, infer protected traits, or count relay deliveries as engagement. Provider visibility, user grant, native and Atlas moderation precede publication; ranking never turns a denial into an allow. Exact identity dedup is not semantic similarity.

## Recommended staged algorithms
1. Canonical ActivityPub URI + verified original actor/native ID, SHA-256 storage key with exact comparison. Exact duplicate transport deliveries merge provenance. Distinct posts sharing a URL can be grouped as a story, not merged as action targets.
2. Character shingle Jaccard as a bounded near-copy baseline; MinHash/LSH (Broder) for larger document pools, or SimHash (Charikar) for compact angular resemblance candidates. Verify candidates with exact similarity, author/entity/time context; no destructive semantic merging, short text abstains, translations and contrasting opinions remain distinct.
3. Hybrid lexical BM25 and dense multilingual embedding retrieval, exact topic/origin/recency lanes. Reciprocal Rank Fusion (RRF, k=60 baseline) combines ordinal ranks without incomparable raw score scales. Explicit weights are proposed, not trained. MMR-style reranking reduces near-repetition while preserving separate native posts. Use exact cosine on bounded local pools; HNSW/pgvector only if measured server-scale retrieval justifies it. Filtered ANN needs recall tests, not authorization by index.
4. Reuse existing opt-in EmbeddingGemma device model / exact model-and-input IndexedDB vectors first. Evaluate multilingual E5-small/base/large and BGE-M3 as alternatives; BGE-M3 supports dense, sparse and multi-vector retrieval. Test device memory, latency, multilingual quality and model license before adding any model. MMTEB/MTEB are comparative starting points, not proof of Atlas quality or an absolute best model.
5. Optional cross-encoder reranking only on bounded top-K after inexpensive retrieval, e.g. multilingual BGE reranker candidate subject to evaluation. LambdaMART/LightGBM is a later supervised ranking candidate when consented, representative relevance labels exist; no automatic engagement collection. Compare against deterministic recency/RRF/MMR baseline. Related content is a separate intent: same-model cosine + lexical/entity/time evidence, not an authorization or identity signal.

## Implemented candidate primitives
Bounded 200 inputs, eight rank lanes, 40 output items, deterministic score and timestamp/ID ties, duplicate ID rejection, RRF, incremental MMR redundancy, same-size finite normalized vector cosine, Unicode character-shingle resemblance, and exact-input existing IndexedDB vector lookup with caller-provided current owner/grant/policy/model fence. No new storage, provider call, model download, activated ranker or personalized tracking. Must pass only independently cleared rows; caller must fence publication as well. Existing semantic indexer owner-switch/edit lifecycle needs hardening before feeding relayed material into it. No on-device ANN required for initial small pools. Missing vectors are absent optional evidence, not filter clearance.

## Durable Streams and device state
#434 uses existing owner hubs and one coalesced per-replica committed snapshot revision lookup, no new Fedizen connection. Revision-only events reconcile existing owner query cache and withdraw expired results. Replay is not an authorization decision; PostgreSQL is authoritative. Next: transactional outbox or equivalent durable change feed for exact add/update/remove, bounded replay, atomic device offset+data checkpoint and resync after gap; reuse current owner-scoped feed storage rather than introduce duplicate caches. Persist only validated public hints or previously authorized local data under appropriate owner/grant/policy revision; never restore owner moderation verdicts as unconditional permission. No speculative content or background provider egress from ranking. On logout/disconnect/owner switch withdraw cached results and cancel in-flight work. Client offline cannot prove latest remote deletion/revocation.

## Acceptance
Use human-labeled multilingual Atlas test corpus: identical originals, boosts, same-link independent commentary, quotes, translated/rephrased stories, negation, conflicting claims, niche topics, spam, edits and deletes. Measure exact duplicate precision/recall, near-copy pair precision/recall (prefer abstention over false merge), cluster purity, nDCG@10, MRR, Recall@20/40, source diversity/coverage, repeated-story rate, p50/p95 latency, memory, device battery, provider calls, and stale/revoked publication count (must be zero under certified conditions). Compare chrono, lexical, dense, RRF and RRF+MMR; split by language and time; no unsupported benchmark claims. Suggested warm ranking target p95 <50ms on representative mobile devices (unmeasured). No release until moderation, grant, provider visibility and recovery acceptance. All capacity/threshold defaults are proposed tuning knobs.

## Primary references
- https://doi.org/10.1109/sequen.1997.666900 (Broder, resemblance/containment)
- https://dblp.org/rec/conf/stoc/Charikar02.html (Charikar, similarity sketches)
- https://doi.org/10.1145/1571941.1572114 (RRF)
- https://doi.org/10.1145/290941.291025 (MMR)
- https://arxiv.org/abs/2402.05672 (multilingual E5)
- https://arxiv.org/abs/2402.03216 (BGE-M3)
- https://proceedings.iclr.cc/paper_files/paper/2025/hash/fc0e3f908a2116ba529ad0a1530a3675-Abstract-Conference.html (MMTEB)
- https://www.sbert.net/examples/sentence_transformer/applications/retrieve_rerank/README.html (retrieve/rerank)
- https://lightgbm.readthedocs.io/en/stable/Parameters.html (LambdaRank)
- https://arxiv.org/abs/1603.09320 (HNSW)
- https://github.com/pgvector/pgvector (exact/approximate vector retrieval)
- https://github.com/durable-streams/durable-streams/blob/main/PROTOCOL.md (replay semantics)
- https://www.inkandswitch.com/essay/local-first/ (local-first goals)
