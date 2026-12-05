/**
 * Active open-source Vite + TanStack Start + Nitro configuration.
 * vite.config.ts re-exports this exact Railway build configuration.
 * Keep pinned Vite 7, TanStack Start 1.168 and Nitro 3; CI exercises
 * the Node/SSR build and smoke test. No former Lovable Vite wrapper.
 */
import { defineConfig } from 'vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import viteReact from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import tsconfigPaths from 'vite-tsconfig-paths';
import { nitro } from 'nitro/vite';

export default defineConfig({
  plugins: [
    tsconfigPaths(),
    tailwindcss(),
    nitro({ preset: 'node-server', plugins: ['./src/lib/ingestion-runtime.server.ts'] }),
    tanstackStart({
      // Preserve Atlas's HTTP error-boundary and security-header wrapper,
      // rather than replacing it with TanStack Start's bare server entry.
      server: { entry: 'server' },
    }),
    viteReact(),
  ],
  resolve: {
    dedupe: ['react', 'react-dom', '@tanstack/react-router', '@tanstack/react-start'],
  },
});
