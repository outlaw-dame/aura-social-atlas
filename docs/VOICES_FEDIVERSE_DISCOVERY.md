# Voices to know — federated creator discovery and follow-aware release gate

Date: 2026-11-29. Component: Atlas (Bonfire client of Fedizen).
This is **candidate discovery**, not a second federation timeline, and not a replacement for Bonfire follow/moderation decisions. Account handles must remain verified at follow time by Atlas's existing WebFinger → actor match check.

## Verified public discovery sources

| Software / source | Input | Selection and trust boundary | Freshness |
|---|---|---|---|
| FediDB | `GET api.fedidb.org/v1/popular-accounts` | Federated popular accounts; original upstream follower counts and server-software classification; existing integration | Daily |
| Castopod | `GET index.castopod.org/podcastindex.json` | Active shows with source popularityScore; show handles from verified source URL shape | Daily |
| Inkwell | `GET api.inkwell.social/api/explore/writers?limit=12` | Public writers with >=3 entries, by source ink count | Daily |
| Ghost Explore | The openly published [Social Web directory](https://explore.ghost.org/social-web) | 11 editorially nominated journalist/creator/publisher ActivityPub handles, without invented audience counts; source-listed handles checked against actual WebFinger before follow | Curated updates |
| Misskey | `POST https://misskey.io/api/users` | Origin-only, discoverable and non-suspended users, real follower counts, filtered to active creator bios | Daily when all providers succeeded |
| Sharkey | Same `/api/users` family on `sharkey.world` | Feature-compatible public endpoint; gracefully drop if instance differs | Same |
| Catodon | Same endpoint on `comuna.social.br` | Software fork / instance-specific support: failures isolated, never fabricated | Same |
| Mastodon | `GET /api/v1/directory?limit=40&order=active&local=true` on `mastodon.art`, `wandering.shop` | Server's public **opt-in** account directory, only non-bot, unlocked, locally verifiable creators | Same |
| Pixelfed | `GET https://pixelfed.social/api/landing/v1/directory` | Documented **No token** first page; source-owned accounts with >=3 public posts, >=25 followers and creator bio | Same |
| Loops | `GET https://loops.video/api/v1/starter-kits/top-creators` | Approved Starter Kit participants; **total_kits is NOT follower count**; no arbitrary/video-stream scraping | Same |
| PeerTube | Existing curated channels + FediDB | Channel URL and ActivityPub Group actor, no claimed global ranking | Curated / FediDB |
| Micro.blog, Write.as/WriteFreely, WordPress, Plume, Ghost blogs, Hometown, Misskey forks and compatible AP software | Existing curated real handles, platform-agnostic FediDB classified candidates | No assumed universal API or invented person handles; unparseable blog URL isn't shown as a followable account | Curated / FediDB |
| Owncast | Opt-in directory at `owncast.directory` | Documented IPTV export lacks reliable person-actor identity and content-safety metadata. **Not ingested directly as follow suggestions** until a signed/verified AP actor and safe listing can be established | Deferred |

References: Official Pixelfed Discover API (public `/api/landing/v1/directory` vs **token-required** popular accounts), Misskey upstream `packages/backend/src/server/api/endpoints/users.ts`, Loops upstream `StarterKitService.php` and `WebPublicController.php`, Mastodon API directory reference, Ghost Explore Social Web directory, Owncast official directory/ActivityPub specifications, PeerTube REST search/channel docs.

**Important:** A failed/differing directory implementation yields zero candidates from that source, not a fake account, a source-wide outage, or a federation bypass. A source group is marked complete only when *every configured provider* succeeded. A partially available group is retried after at most 15 minutes, never persisted as a supposedly complete daily snapshot.

## Per-account follow exclusion

1. Only authenticated owner-scoped `getFollowedHandles`, with the Fedizen OAuth read grant, reads the user's **complete** paginated following list. All relays are excluded from person suggestions.
2. An incomplete list, no connection, upstream refusal, logout or a read in progress means **no signed-in voice cards**; show a plain message and Retry. Never interpret an error as an empty followed list.
3. A manual Retry uses a one-shot `refresh: true` option to invalidate only the authenticated owner's stale 10-minute following cache; normal subsequent refreshes do not force fresh server scans.
4. Following/requesting a creator from any Atlas profile immediately adds its normalized full handle to an **owner-only client query** (no persistent or shared public storage). The visible six-slot list reflows to the next eligible creators without duplicates. A successful unfollow updates this exclusion set and then revalidates the complete Fedizen list.
5. Per-user exclusion state is never added to public directory requests, shared daily lookup caches or the global voice list. No private tokens are sent to third-party directory hosts.
6. Actual follow mutations still require independently verified WebFinger/actor identity via existing `findOnFedizen`. Source-directory assertions alone never authorize following another actor.

**Moderation expansion:** Before featuring blocked/muted accounts, integrate a complete owner moderation snapshot covering blocked accounts and instances, as is required for personalized Spotlight. The directory is a public discovery source, not a license to bypass those owner controls. Handle this as a separate, exact-policy release gate rather than inferring block status from a partial list.

## Resource budget / security

- All directory endpoints are fixed origin URLs, not derived from user-controlled handles. Requests use `credentials: omit`, no OAuth headers, `redirect: manual`, strict JSON MIME and capped streaming response size (up to 8 MB for the preexisting Castopod Index).
- Provider endpoint budget 5 s each, concurrent within the global directory call. In-memory coalescing prevents one remote call per reader; 24 h complete cache vs 15 min partial cache. No background polling, no account-wide endpoint scans.
- Only public HTTPS URL/icon fields pass through; local usernames are constrained; no blind redirects to media hosts or arbitrary remote probes.
- Preserve exact account handle identity, never deduplicate people by screen name. Popularity/counts reflect *the metric each source actually publishes*.
- Live sources may be unavailable. Curated candidates and other sources remain available; their absence doesn't authorize unfiltered signed-in suggestions.

## Required acceptance tests

- Simulated pages with 0, 1, >6, and duplicate candidates; same handle from two directories dedupes, two different accounts with same display name do not.
- Large, multiple-page Fedizen following list including remote handles, local Fedizen handles, relays, requested follows, incomplete/429/error and manual Retry. No followed/restricted suggestions shown. Following a displayed creator instantly replaces their card.
- Source failure/redirect/HTML/malformed/oversize returns safe partial result; same source retries within 15 min while healthy completed source is reusable. Cross-user isolation.
- Exact-head TypeScript, regression suites, production build, Device Lab, Codex review, review threads and staging Railway deployment before marking production-ready.
