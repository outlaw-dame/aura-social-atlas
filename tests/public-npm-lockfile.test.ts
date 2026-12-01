import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

describe('Atlas dependency provenance is independent of Lovable infrastructure', () => {
  test('frozen lockfile resolves cached public tarballs through the public npm registry', () => {
    const lock = readFileSync('bun.lock', 'utf8');
    // Bun lockfile is JSONC. Never parse or rewrite the checksum and package
    // graph at runtime; the frozen Bun install validates exact resolution.
    // Bun 1.4's canonical regenerated lock may represent official npm URLs
    // as an empty string (registry configured in bunfig), not an explicit
    // tarball URL. Both forms are safe only when the local registry is pinned.
    const urls = [...lock.matchAll(/https?:\/\/[^"\s]+\.tgz/g)].map(m => m[0]);
    const packageEntries = [...lock.matchAll(/^    "[^"]+": \["[^"]+",/gm)];
    expect(packageEntries.length).toBeGreaterThan(500);
    expect(urls.every(u => u.startsWith('https://registry.npmjs.org/'))).toBe(true);
    const bunfig = readFileSync('bunfig.toml', 'utf8');
    expect(bunfig).toContain('registry = "https://registry.npmjs.org/"');
    expect(lock).not.toContain('@lovable.dev');
    expect(lock).not.toContain('lovable-core-prod');
    expect(lock).not.toContain('sandbox-npm-cache');
    expect(lock).not.toContain('europe-west1-npm.pkg.dev');
    expect(lock).not.toContain('europe-west4-npm.pkg.dev');
    expect(lock).toContain('sha512-');
  });

  test('old Lovable SDK is not imported by the active Vite config or auth route', () => {
    const vite = readFileSync('vite.config.ts', 'utf8');
    const oss = readFileSync('vite.opensource.config.ts', 'utf8');
    const auth = readFileSync('src/routes/auth.tsx', 'utf8');
    expect(vite).toContain("export { default } from './vite.opensource.config';");
    for (const s of [vite, oss, auth]) {
      expect(s).not.toContain('@lovable.dev/');
      expect(s).not.toContain("integrations/lovable");
    }
  });
});
