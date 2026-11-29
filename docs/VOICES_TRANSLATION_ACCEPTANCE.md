# Voices to Know — translation and release acceptance

**Owner:** Atlas client, `outlaw-dame/aura-social-atlas`. Fedizen remains the Bonfire authority for follows, blocks, mutes and identity. Voices source catalog and independent 45-day public-activity gate are unchanged by translation.

## Baseline evidence (2026-11-29)

- PR #312 merged as `45c0ac3aff0d014a310adfeab0b8a2b6107a9dfd`.
- Railway **atlas-bonfire-client-staging → staging → atlas-web-staging** confirmed a `SUCCESS` deployment for this exact commit at `2026-11-29T14:09:41Z`; Cloudflare tunnel, web and streams services all reported healthy replicas.
- This proves deployed code and process health; **not** successful interactive multilingual behavior. The existing browser connector provides tab discovery but cannot control the live page for this acceptance run. Network access from the local container to the public staging hostname was unavailable.
- Runtime logs also recorded separate Fedizen moderation-read latency (blocks/mutes ~5 s), 429s (e.g. relationships, home/notifications, markers), and a client-abort SSR error. Investigate as independent performance/error-handling work; never weaken user moderation to conceal that latency.
- PR #315 corrects regional locale precedence and prevents irrelevant global translation setup prompts. Verify its own exact-head CI, review and Railway deployment independently.

## Language and engine contract

The selected **Settings → Intelligence → Translation → Translate into** preference wins. Without an explicit preference, use the reader's ordered `navigator.languages` (which generally reflects browser/device language preferences). If the browser offers no supported locale, the existing English fallback remains. The web app cannot independently read an OS language preference hidden by the browser.

Regional selections matter: `pt-PT`, `pt-BR`, `en-GB`, `en-US`. The exact resolved locale goes into both translation requests and the public copy cache, so Portuguese variants cannot silently share answers. Chinese script semantics stay in `readingKey`. No personalized following/mute/block state, access tokens, provider keys or private text may enter the public cache.

Only verified public creator *copy* is translated: biography + specialty label. The verified creator's name, @handle, URL, follow identity and the 45-day public-activity qualification stay original and unmodified. "Show original" restores the public source copy. If a translator drops protected links, mentions, hashtags or emoji, reject its answer rather than display a corrupted identity.

On-device translation is preferred when available. Automatic device translation may not download a language pack without a user gesture. DeepL or AI requires the reader's configured translation provider; automatic external translation further requires cloud-auto consent. No engine means the original remains visible, with contextual setup guidance only when content genuinely needs translation. A revoked permission/owner/locale fences queued operations, provider fallback, internal AI structured-output retry, and final UI state mutations. Requests already dispatched cannot be undone.

Successful answers are retained in bounded **device-local** storage for 14 days, keyed by exact original handle, biography, specialty and resolved target locale. This is not a shared CDN/server cache. No cloud inference or network request should run on a valid cache hit.

## Live acceptance matrix (pending human browser verification)

| Case | Expected observable result |
| --- | --- |
| Desktop browser `pt-PT`, app target unset; English curated creator | Biography and English editorial topic translated to European Portuguese when a permitted engine can translate; DeepL uses `PT-PT` |
| Desktop browser `en-GB`, app target unset | English dialect retained for English-target translation, never silently `EN-US` |
| App explicitly `pt-BR`, browser `pt-PT` | Application choice wins; `PT-BR` is sent and cached separately |
| App explicitly `pt-PT`, browser `en-US` | `PT-PT` is used, not the unrelated English regional default |
| Switch `pt-PT` → `pt-BR` → `pt-PT` | No old translation shown in the wrong language; switching back reuses cached `pt-PT` copy |
| Edit a directory biography/specialty (test fixture) | Exact-source cache miss; only the changed content can be translated and stored |
| No biography, only specialty | Can translate and cache specialty without repeated provider calls |
| Browser with no built-in Translator and no configured cloud provider | Original copy stays readable; contextual setup text appears only when the card actually needs translation |
| Blocked language-pack download during automatic translation | No automatic download or cloud fallback without permission; original remains readable |
| Tap Translate | Explicitly permitted service can run; failures show original, never a stale spinner |
| Revoke cloud-auto while a request is queued | No new external dispatch for queued work, provider failover or structured-output 400 retry; stale completion never replaces current copy |
| Browser reload after successful translation | Same source+locale reads device-local cache without a new provider request |
| iOS Safari and Android Chrome | Both render creator cards and original toggles; actual engine availability is browser-dependent |
| Follow a recommended creator | Newly followed or pending-account candidate disappears and the next eligible account fills its slot; locale handling does not change follow behavior |
| Block/mute an account or domain | Existing moderation and discovery controls still determine eligibility; translation never bypasses them |
| Rotate to the next six cards | No unrestricted provider fan-out; bounded queue and on-screen visibility gate apply |

## Verification protocol

1. Identify **exact deployed commit** in Railway's active service; verify the public page is reachable via the Cloudflare tunnel in a real browser.
2. Sign in with an authorized staging test account (or verify the signed-out public catalog); do not put credentials or translation keys in logs, issues or screenshots.
3. Inspect Network in the browser: public catalog and public recency reads only, no private account data in the translated-copy cache. Record provider request count for a cold locale, warm locale and post-switch locale.
4. Exercise consent changes during slow requests and a forced HTTP 400 mock (test harness); verify no *subsequent* provider dispatch.
5. Confirm real follow replacement and blocked-account filtering remain correct under rate limits, without returning unmoderated suggestions.
6. Record supported browsers, exact commit, language/region and engine, and pass/fail evidence. Mark interactive acceptance **incomplete** until these runs actually occur.

## Automated coverage

`tests/translation.test.ts` tests pure locale/variant semantics and DeepL target mappings. `tests/voice-translation.test.ts` covers cache isolation by source/locale, TTL, token preservation and consent fences; its mocked HTTP 400 test verifies no second schema-fallback request after permission revocation.

Branch CI (type-check, security tests, web build, Device Lab and gateway checks) is a **merge gate**, but is not a substitute for the above real-browser acceptance.
