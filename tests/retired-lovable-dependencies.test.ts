import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

describe('the retired Lovable SDKs cannot re-enter the Atlas runtime', () => {
  test('no direct auth/build Lovable dependencies or SDK module remains', () => {
    const manifest = JSON.parse(readFileSync('package.json','utf8'));
    const names = Object.keys({...manifest.dependencies,...manifest.devDependencies,...manifest.optionalDependencies});
    expect(names.filter(n => n.startsWith('@lovable.dev/'))).toEqual([]);
    // The Node WebSocket security test must not rely on an incidental
    // transitive package once the retired Vite wrapper is pruned.
    expect(manifest.devDependencies.ws).toBe('8.22.0');
    expect(existsSync('src/integrations/lovable/index.ts')).toBe(false);
    expect(readFileSync('vite.config.ts','utf8'))
      .toContain("export { default } from './vite.opensource.config';");
  });

  test('canonical lockfile prunes all Lovable SDKs and their mirror', () => {
    const lock = readFileSync('bun.lock','utf8');
    expect(lock).not.toContain('@lovable.dev/');
    expect(lock).not.toContain('lovable-core-prod');
    expect(lock).not.toContain('sandbox-npm-cache');
    expect((lock.match(/sha512-/g) ?? []).length).toBeGreaterThan(750);
  });

  test('all package resolution uses the public registry and the release-age policy has no exceptions', () => {
    const cfg = readFileSync('bunfig.toml','utf8');
    expect(cfg).toContain('registry = "https://registry.npmjs.org/"');
    expect(cfg).toContain('minimumReleaseAge = 86400');
    expect(cfg).not.toContain('minimumReleaseAgeExcludes');
    expect(cfg).not.toContain('@lovable.dev');
  });
});
