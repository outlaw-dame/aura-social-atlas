/**
 * Independent open-source Vite + TanStack Start + Nitro candidate.
 *
 * This file does NOT replace vite.config.ts or alter Railway builds yet.
 * CI exercises this config against the repo's existing, pinned Vite 7,
 * TanStack Start 1.168 and Nitro 3 packages before any toolchain cutover.
 * Do not duplicate plugins with the former Lovable Vite wrapper.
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
