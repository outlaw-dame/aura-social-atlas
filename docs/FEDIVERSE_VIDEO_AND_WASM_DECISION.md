# Federated video playback and WebAssembly decision (29 November 2026)

## Scope and boundaries

Atlas is a Bonfire client of Fedizen, not a replacement instance or a new
media delivery service. Fedizen owns signed federation delivery, per-account
authorization and its read API. Atlas may enrich **public** media by reading a
bounded number of verified origin objects using existing SSRF-guarded HTTP
fetches; it must not fetch private/unlisted posts, proxy remote video bytes,
borrow viewer bearer tokens for other hosts, or bypass reader moderation.

## Confirmed provider formats

| Provider | ActivityPub projection | Browser playback | Explicit provider embed |
| --- | --- | --- | --- |
| Loops | `Create{Note}` with `Document` `mediaType: video/mp4`; AP `preview` may have nested `url.href` | Play the explicitly declared public video attachment using Atlas's existing shared player | Own-origin `/embed/{shortcode}`, opt-in at Loops, user-initiated only |
| PeerTube | `Video`, `attributedTo` includes account/channel; `url` offers progressive streams and/or HLS master | Native video for supported full tracks, HLS through native Safari or lazily loaded hls.js | Only an explicit valid `embedUrl`; its **absence may mean creator restrictions** |
| Mastodon/Pixelfed and compatible apps | Status media attachments with `video`/`gifv`; some Bonfire imports are `unknown` despite a known video filename | Typed video and explicitly recognized video files; GIF-like videos are muted, looping and motion-aware | No generic iframe inferred from arbitrary posts |

A Loops `Note` is not a PeerTube `Video`. We cannot infer media type
from a video-looking title, nor can we assume every CDN URL serves video
without MIME evidence. The originating Note's `Document.mediaType` is the
relevant proof even when its URL has no filename extension.

### Origin-rescue safety contract

- Only a post explicitly marked `visibility: public` and with a public HTTPS
  origin URI and actor is a candidate.
- Limit to recognisable Loops AP video-object paths or PeerTube watch/video
  paths. Resolve at most 4 per feed page, at most 3 concurrent reads, and a
  1.25 s page budget; unfinished public responses may populate a bounded cache.
- The fetched ActivityPub object must have the **exact original ID**, remain
  on its origin host after redirects, address `Public`, and name the same
  original actor in `attributedTo`. Caching a public object is not permission
  to apply it to a different author's status.
- Use the existing HTTPS, public-DNS-only, redirect-revalidated, 3.5-second,
  512-KB body-limited `safeFetch`; do not fetch media files server-side.
- Persist no per-user video ledger. Negative cache entries expire quickly.
- Retain originating sensitivity and do not render embeds until the reader
  actually clicks. The same moderation and feed authorization gates still run
  before presentation.
- Cross-origin media are external network requests on the **reader's own
  device**; iframe embeds use a sandbox and no referrer.
- If Fedizen has **not federated** a post, Atlas cannot safely conjure a new
  personalized feed from unrelated origins. That is a separate provider/relay
  ingestion problem, not a video decoder problem.

### Verification and gaps

Tests cover exact public/actor identity, unsafe URL rejection, no private
fetches, extended Loops MIME, PeerTube streaming/embeds and cross-page
retrieval sharing. Exact-head CI (type-check, security, build and Device Lab)
and a staging deployment are required before release.

Origin servers can still reject an anonymous ActivityPub GET (signed-fetch
requirements) or omit explicit embed permissions. In that case Atlas retains
the original link and does not bypass the provider's controls. Separately,
Fedizen can lose media metadata during its Mastodon-compatible projection;
the underlying Bonfire mapping needs a provider-side compatibility fix if
it persists. Playback fixes do not increase how many remote videos Fedizen
actually ingests.

## WebAssembly assessment — **do not introduce a general-purpose WASM video codec**

The current implementation already uses a single shared HTML video element,
native HLS where available, lazily imported **hls.js** for MSE-capable browsers,
and native Media Session/Picture-in-Picture APIs. Hardware-supported native
decoders are the correct fast, battery-efficient default. WebAssembly FFmpeg
and software decoders add downloaded binaries, memory copies, transcoding
overhead, update and supply-chain maintenance, cross-origin complications and
often worse battery life. They would **not fix missing federation metadata**.

**Potentially good WASM candidates, after profiling:**

1. Isolated, CPU-heavy **on-device image preprocessing** for uploads if
   Canvas/WebCodecs fail measured latency, memory and image-quality targets.
2. Specialised, non-media data processing that clearly outperforms worker
   JavaScript for realistic devices, including low-memory iPhones and Android.
3. A codec not available in any target browser, only if a representative
   corpus and progressive enhancement justify the added binary and memory.

**Use native first**: Canvas / imageBitmap / WebCodecs, HTML video,
MediaCapabilities, HLS/MSE, and Web Workers. Require before proposing WASM:
cross-browser benchmarks (Safari/iOS, Firefox and Chromium/Android), byte
cost and cold-start on mobile, p95 latency, peak RSS/memory, battery/power
behaviour, reproducible builds, license review, fuzzing for untrusted media,
fallback when WASM or streaming compilation is disabled, and monitoring of
real-world adoption.

**Do not turn on COOP/COEP or SharedArrayBuffer requirements globally** for
threaded WASM: doing so can break arbitrary-origin ActivityPub images,
cross-origin HLS and opt-in video embeds without compatible CORP/CORS
headers. If a later WASM feature genuinely needs cross-origin isolation,
scope it to a dedicated worker/page with a reviewed isolation plan.

### Primary references

- Loops server `FEDERATION.md`, `CreateActivityBuilder.php`,
  `routes/web.php`, `EmbedController.php` (upstream source).
- PeerTube official ActivityPub `Video` model, embed policy, HLS docs.
- Mastodon `AUTHORIZED_FETCH` deployment documentation.
- W3C WebCodecs explainer; MDN Media Source Extensions and Media Capabilities.
- Atlas's `src/lib/fedi-video.ts`, `src/lib/video-player.ts`,
  `src/lib/article-author.server.ts`, `src/lib/spotlight-personal.server.ts`.

Decision: **No new WASM runtime or codec dependency in this work.** Revisit
only on measurable evidence that a specific native/browser operation is the
bottleneck.
