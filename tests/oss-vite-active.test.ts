import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = (name: string) => readFileSync(name, 'utf8');

describe("Railway canonical Vite configuration uses only upstream open-source plugins", () => {
  test('active Vite entry re-exports the independently parity-tested config', () => {
    const active = src('vite.config.ts');
    expect(active).toContain("export { default } from './vite.opensource.config';");
    expect(active).not.toContain('@lovable.dev/vite-tanstack-config');
    expect(active).not.toContain('cloud-auth-js');
  });

  test('SSR error wrapper, Node preset, React, Tailwind, and paths remain explicit', () => {
    const config = src('vite.opensource.config.ts');
    for(const dependency of [
      '@tanstack/react-start/plugin/vite', '@vitejs/plugin-react',
      '@tailwindcss/vite', 'vite-tsconfig-paths', 'nitro/vite',
    ]) expect(config).toContain(dependency);
    expect(config).toContain("nitro({ preset: 'node-server', plugins: ['./src/lib/ingestion-runtime.server.ts'] })");
    expect(config).toContain("server: { entry: 'server' }");
    expect(config).not.toContain('@lovable.dev/');
  });

  test('Node/SSR smoke is required, not just a static asset', () => {
    const workflow = src('.github/workflows/atlas-oss-vite-parity.yml');
    expect(workflow).toContain('/auth');
    expect(workflow).toContain('x-content-type-options: nosniff');
    expect(workflow).toContain('content-security-policy');
    expect(workflow).toContain('vite build --config vite.opensource.config.ts');
    expect(workflow).toContain('bun install --frozen-lockfile');
  });
});
