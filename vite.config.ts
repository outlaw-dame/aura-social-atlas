/**
 * Atlas's active Railway Vite build uses only upstream open-source plugins.
 * The identical config is compiled and HTTP-smoke-tested independently by
 * atlas-oss-vite-parity.yml. No Lovable provider, Vite wrapper or mock may
 * be injected by the build.
 *
 * Keep the pinned TanStack Start 1.168 / Nitro 3 / Vite 7 versions until
 * a separate reviewed version-upgrade gate. The custom src/server.ts entry
 * supplies Atlas's SSR error and response-security wrappers.
 */
export { default } from './vite.opensource.config';
