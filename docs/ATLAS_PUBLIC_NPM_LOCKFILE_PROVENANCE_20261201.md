# Atlas lockfile package provenance — remove retired Lovable cache

## Subsequent full Lovable package prune (#369)

PR #369 removes unused `@lovable.dev/cloud-auth-js` and `@lovable.dev/vite-tanstack-config` from package.json and their orphaned entries from the Bun-generated lockfile, deletes the inactive OAuth bridge, and pins the default package registry in bunfig.toml. The first regeneration preserved all 799 retained package names, versions and SHA-512 hashes while removing 35 unused entries. Full CI revealed that the Node WebSocket test had been relying on a transitive `ws` package from the retired wrapper; it is now declared directly as pinned `ws@8.22.0`, restored with its exact previous checksum. A second isolated regeneration retained all 799 existing entries without changes and restored only `ws`, for a final **800 entries (34 net removed)**. The lockfile now uses Bun's canonical empty URL for public-registry packages, which is resolved via explicit `[install] registry = "https://registry.npmjs.org/"`; this supersedes the first-stage #368 policy of explicit public tarball URLs. This cleanup must pass full CI and Railway deployment before being considered active.


**2026-12-01, release-engineering change only.** Atlas on Railway uses the upstream Vite/TanStack Start/Nitro plugins from #367, with Bonfire/Fedizen and Atlas Supabase as the only social/identity authorities. Lovable is no longer an active service.

## Problem and verified initial inventory

`bun.lock` contained **208 tarball URLs** on Lovable's `europe-west1-npm.pkg.dev` and `europe-west4-npm.pkg.dev` Google Artifact Registry proxy. They are conventional npm tarballs served by `lovable-core-prod/sandbox-npm-cache/`, including third-party packages such as `@ai-sdk/*`, `@babel/*`, and binary parser packages. The lockfile also still declares two legacy, now unused packages: `@lovable.dev/cloud-auth-js` and `@lovable.dev/vite-tanstack-config`.

A working Node build does NOT establish that local/deployed dependency installations are independent of the retired proxy. New machines or CI runners may be unable to resolve a private origin or may be bound to an unnecessary vendor's cache.

## This PR's narrowly constrained migration

Replace only those **208 exact URL prefixes** with `https://registry.npmjs.org/`, retaining the original package name, exact version, nested dependency requirements and Bun-recorded `sha512` integrity string in every `packages` tuple.

**Before and after:** the lockfile contained 834 `sha512-` occurrences. No package version or checksum is intentionally changed. New `tests/public-npm-lockfile.test.ts` prohibits URLs to the former proxy and enforces public HTTPS npm tarball origins. GitHub CI's `bun install --frozen-lockfile` exercises the recorded artifact checksums, followed by app type checks, response/privacy tests, Atlas/Device Lab builds, the upstream Vite/Nitro SSR/HTML-header smoke and CodeQL.

### Why not regenerate or upgrade every dependency at once?

Removing the retired `@lovable.dev/*` packages will change the dependency graph and could update transitive versions and build behavior. That is a separate, reviewed lockfile regeneration gate. Here the graph stays pinned, and the only intentional change is which registry serves byte-for-byte integrity-checked packages.

**Never** remove SRI hashes, disable TLS, add npm credentials to a client bundle, substitute local file URLs, or accept an unverified tarball. If public npm's bytes do not match the retained digest, CI must fail and the specific package must be investigated; do not turn off integrity checks.

## Staging acceptance

1. Public npm frozen install and full test/build workflows pass at exact PR head; review CodeQL.
2. Merge only with reviewed provenance, then verify Railway's exact deployed `main` commit marked SUCCESS and that no privileged origin credentials are required.
3. Next, remove unused Lovable SDK packages and the dormant `src/integrations/lovable/index.ts` in a separate source+lockfile PR, regenerating `bun.lock` with pinned versions and reviewing any changed transitive graph. Perform true Railway OAuth/cookie smoke after any change to bundled modules.

This does not solve P0 release blockers: #325 distributed owner authorization at HTTP response delivery and #344 provider-authoritative older-window content revision.
