# Removing the legacy Lovable Vite wrapper — isolated upstream parity gate

## Retired SDK lockfile-prune stage (#369)

The subsequent isolated PR #369 removes both unused `@lovable.dev` package declarations and the inactive OAuth bridge. An isolated Bun 1.4.3 regeneration from public npm initially pruned 35 orphaned entries with 799 retained names/versions/SRI hashes unchanged. Full CI then exposed an undeclared Node WebSocket test fixture that depended on transitive `ws` from the old wrapper. Atlas now declares the **previously locked `ws@8.22.0`** as an exact dev dependency, with its original SHA-512 checksum. A second regeneration proved the 799 retained entries unchanged and restored only that exact `ws` package: **800 entries total, 34 fewer than the original 834**. The temporary write-capable generation workflow was deleted before final review. This stage becomes the active repository state only after #369 merges and Railway successfully deploys it. Keep historical sections below for the audit trail; they do not authorize reintroducing Lovable.


## Subsequent active-build cutover (separate PR #367)

After the #365 candidate built and booted successfully, #367 switches `vite.config.ts` to **re-export** the same upstream plugin configuration. The enhanced parity job now additionally requires a real SSR `/auth` HTTP 200 and Atlas's HTML security headers, not just static files. Existing pinned package versions remain unchanged. The obsolete Lovable packages are *not* yet removed from `package.json`/`bun.lock`; those are reserved for a later frozen-lockfile cleanup PR. This paragraph supersedes the initial "candidate only" status below **once #367 has passed all CI, merged and successfully deployed to Railway**. Do not treat a passing build in GitHub as acceptance of production OAuth, cookies or all server functions.


## Active runtime (verified 2026-12-01)

Atlas deploys GitHub `main` via Railway Node/Nitro and uses its own Supabase Auth/PostgreSQL. Lovable is retired: the login and database-target fallbacks were removed in #361. The remaining `@lovable.dev/vite-tanstack-config` package is a *build-only* wrapper; deleting it without a working replacement could break SSR and server functions.

## Scope of this candidate

**No production build change.** `vite.config.ts`, Railway variables, package.json and `bun.lock` are untouched. `vite.opensource.config.ts` supplies only the pinned, upstream/open-source packages that are already in the frozen dependency graph:

| Purpose | Upstream package |
| --- | --- |
| TanStack Start server functions and route integration | `@tanstack/react-start/plugin/vite` |
| Node HTTP server and `.output/server/index.mjs` | `nitro/vite` with explicit `node-server` preset |
| React | `@vitejs/plugin-react` |
| Tailwind CSS 4 | `@tailwindcss/vite` |
| TypeScript aliases such as `@/...` | `vite-tsconfig-paths` |
| Vite configuration | `vite` |

**Pinned library compatibility:** the source currently declares TanStack Start **1.168.60**, TanStack Router **1.170.41**, Nitro **3.0.260603-beta**, Vite **^7.3.1**. Do not silently upgrade Start, Vite or Nitro during a wrapper migration. Each native Vite plugin is imported explicitly; the legacy wrapper and its private mock/preview features are not loaded by this candidate.

**Retain Atlas's `src/server.ts`** custom HTTP error boundary/security-header entry using `tanstackStart({server:{entry:'server'}})`. This wrapper protects against catastrophic SSR failures and provides security headers; the migration must not bypass it.

## CI acceptance / rollback

- A dedicated GitHub workflow compiles the *independent* candidate via `bunx vite build --config vite.opensource.config.ts` under `NITRO_PRESET=node-server` with **synthetic public** Supabase inputs; it type-checks the candidate, checks Node entry/static manifests, boots the compiled server, and retrieves `/robots.txt` with HTTP 200.
- The existing `vite.config.ts` remains the only app build used by Railway and existing CI; a candidate failure does not affect live staging.
- Before switching, verify SSR HTML on `/auth`, server-function routing and OAuth callback origins under a disposable Railway preview (including error boundary and security headers), long-running WebSocket/HTTP support, bundle size and startup p50/p95 against the baseline. No credential-bearing production tests without consent.
- **Only after parity and review:** change `vite.config.ts` to the verified upstream plugin configuration, remove the dormant Lovable auth integration if unused, remove `@lovable.dev/cloud-auth-js` and `@lovable.dev/vite-tanstack-config` from package.json **with a newly generated frozen `bun.lock`** in a separate PR; run complete tests and observe Railway canary. Do not remove generated historic evidence needed for audit blindly.

Source references: official TanStack Start React hosting/build-from-scratch documentation and its upstream `start-basic` Vite config. This candidate is intentionally a test harness, not a claim that a local Node build proves a production-safe migration.
