# Atlas — instance-provided status translation adapter

Date: 2026-11-30 US Eastern. Implementation branch: `feat/instance-provided-post-translations-20261130`.

## Proven protocol capability

- Mastodon supports authenticated `POST /api/v1/statuses/:id/translate` (a read-like POST) and `GET /api/v1/instance/translation_languages`. Mastodon v2 instance metadata can advertise `configuration.translation.enabled`. The request passes `lang`; the response can contain translated HTML, CW, poll options and attachment descriptions.
  - https://docs.joinmastodon.org/methods/statuses/#translate-a-status
  - https://docs.joinmastodon.org/entities/Translation/
  - https://docs.joinmastodon.org/methods/instance/#view-translation-languages
- Akkoma instead documents `/api/v1/statuses/:id/translations/:language` plus its own translation capabilities. This is NOT the same endpoint and must be implemented as a separately negotiated adapter when Atlas can authenticate to an Akkoma instance:
  - https://docs.akkoma.dev/stable/configuration/cheatsheet/#translation-settings
- Bonfire's own UI can use LibreTranslate/DeepL, but its currently documented Mastodon REST coverage does NOT include `POST /statuses/:id/translate`. The open Bonfire Mastodon-compatibility issue lists translating a status as a missing feature. **Do not claim that current Fedizen supports this API.**
  - https://docs.bonfirenetworks.org/routes.html
  - https://github.com/bonfire-networks/bonfire-app/issues/916

## Scope, privacy and ownership

Atlas is a client for Fedizen/Bonfire. It **never** contacts the remote origin's instance with the Fedizen OAuth bearer, and it never assumes that an ActivityPub server's own translation service can translate on Fedizen's behalf. The single trusted destination for an authenticated translation request is the user's **connected instance**, currently hard-coded to `https://fedizen.net`. Future account providers require individually negotiated capabilities, token ownership and host allowlists.

The user must deliberately select `Your connected instance` in Settings → Intelligence → Translation. On-device remains preferred when available. Instance translation is **manual-only**, even if automatic cloud translation is enabled: full-feed/background per-post calls would exhaust the shared upstream 60 requests/minute limit. This adapter never translates private/direct posts via an external service.

For a manual post with a valid instance-local status ID:
1. Re-read the current provider status with `freshProvider: true`, re-check its **explicit public/unlisted visibility**, source ID and SHA-256 of the current HTML translation units against what the viewer is actually looking at. No user-supplied post HTML is accepted by the server.
2. Submit one `POST /api/v1/statuses/{id}/translate` to **Fedizen only**, using the owner's bearer, a validated language code and form data. The operation passes through the existing per-account read queue, shared-instance REST budget, Retry-After cooldown, fixed-host and redirect denial, 10-second abort, 64 KiB bounded body parser, and owner-grant epoch checks. There are **zero automatic retries**.
3. Parse the response into the existing closed, allowlisted rich-text representation, keeping all immutable identity and visibility fields unchanged. Never render remote HTML directly. Translate CW and poll options only when they can be matched to the source's corresponding field; preserve original attachment descriptions until the normalized source model includes stable attachment IDs.
4. Re-read the current provider status, again fresh. A deleted, edited, now-hidden or unavailable post prevents publication of the stale translation. This final read costs a third request; measure the effect under the shared budget rather than silently bypassing a check.
5. Keep client translations owner/source/provider scoped and cancellable when identity, consent, locale or current item changes. Show `through Fedizen`, never claim on-device privacy for an instance service that may forward data to its chosen translator.

When `configuration.translation.enabled === false`, the Settings option is unavailable. When the instance does not advertise a capability at all, the option can be chosen but does not dispatch until an explicit translation tap. A 404/405/501 from the route displays an unsupported-instance message; the user may choose DeepL or an AI service. The app does not invent a translation or silently switch providers.

## Observed deployed Fedizen behavior (November 30, 2026 Eastern)

The anonymous, zero-token, read-only [CI observation run #46558139087](https://github.com/outlaw-dame/aura-social-atlas/actions/runs/46558139087) returned **HTTP 200** for `GET /api/v2/instance` with explicit `configuration.translation.enabled=false`, and **HTTP 404** for `GET /api/v1/instance/translation_languages`. This does not prove that a POST handler is absent, but the instance itself currently advertises translation API functionality as disabled. Atlas must fail closed for users with a saved `instance` preference when the capability is explicitly disabled and should still permit their separately selected device translator. Neither observation authorizes a blind authenticated POST or a simulated provider success on staging.

Bonfire source inspection established an existing internal translation implementation: `Bonfire.Translation.translate`, `Bonfire.Translation.LiveHandler`, and `Bonfire.Social.PostContents.translate`, called by Phoenix LiveView after reading the post with `Bonfire.Social.Objects.read`. That is NOT a stable Mastodon REST API or an OAuth-capable JSON endpoint. Do not call the `/LiveHandler/Bonfire.Translation/translate` route from Atlas or forward owner OAuth tokens to it; it uses the Bonfire web session/event contract. Provider issue #353 must expose a properly versioned, bounded authenticated API reusing the provider-side content, consent, boundaries and translation service.

Provider references:
- https://github.com/bonfire-networks/bonfire_translation/blob/main/lib/web/live_handler.ex
- https://github.com/bonfire-networks/bonfire_translation/blob/main/lib/translation.ex
- https://github.com/bonfire-networks/bonfire_social/blob/main/lib/post_contents.ex

## Defense in depth: server-side capability guard

PR following #352 also verifies `/api/v2/instance` at the authenticated
`translateWithInstance` server-function boundary, before making a per-post
status read or paid translation request. A literal `enabled:false` rejects
the request as `unsupported-instance` even if a client bypasses the disabled
Settings selector or has outdated React Query data. A 401/403 is denied,
429 is a rate-limit refusal, and upstream 5xx fails without further Fedizen
requests. Unknown or absent metadata does **not** claim a working route:
the browser can attempt translation only by explicit manual selection; the
server still checks current public/unlisted visibility, owner token, payload
digest and final source revision. Existing per-token Fedizen instance metadata
microcaching (10 minutes, successful reads only) avoids an extra upstream GET
on every manual status. These provider metadata checks are not substitutes
for independent authorization-witness certification or a live provider canary.

## Acceptance and rollout

- CI: exact-head Bun security/translation regressions, TypeScript, Atlas build, Device Lab, CodeQL and gateway/Postgres checks.
- Review: independent authorization, request-pacing, Markdown/HTML sanitization, target-language correctness, cross-owner proof and undo/reset concurrency.
- Live canary: a consenting user on an instance actually exposing this API. **Fedizen unsupported is a legitimate negative test**, not a successful live translation demonstration.
- No merge/deploy for this PR solely because mocked Mastodon response tests passed. Confirm the actual provider contract and operator-approved canary before turning on a feature whose implementation is unverified on the connected Bonfire instance.
- The external production security gates in issues #325 (cross-replica revocation) and #344 (provider-wide durable content revisions) remain OPEN. This feature must not be used to claim those resolved.

## Follow-on

A Bonfire-flavor provider patch implementing the Mastodon-compatible translate route over the existing Bonfire Translation extension is the most direct route to working Fedizen instance translation. Verify its owner/audience policy, format and language pairs in an actual provider build before integrating. If Atlas later supports connecting to other instance software directly, add Mastodon and Akkoma adapters behind the signed-in connection's **real** server implementation, never by guessing a post's originating host or forwarding the wrong OAuth token.
