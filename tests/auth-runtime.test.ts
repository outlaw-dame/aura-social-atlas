import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { authUiCapabilities } from '../src/lib/auth-runtime';

describe('Atlas Supabase-only deployment authentication', () => {
  test('no build flag never falls back to the retired Lovable identity provider', () => {
    expect(authUiCapabilities(undefined, undefined)).toEqual({
      runtime: 'supabase', google: false, lovable: false,
    });
    expect(authUiCapabilities(undefined, 'enabled')).toEqual({
      runtime: 'supabase', google: true, lovable: false,
    });
  });

  test('explicit Supabase Google requires explicit provider activation', () => {
    expect(authUiCapabilities('supabase', undefined).google).toBe(false);
    expect(authUiCapabilities('supabase', 'disabled').google).toBe(false);
    expect(authUiCapabilities('supabase', 'enabled')).toEqual({
      runtime: 'supabase', google: true, lovable: false,
    });
  });

  test('stale Lovable and unknown runtime flags cannot reopen external auth paths', () => {
    for (const runtime of ['lovable', 'unknown', '', 'railway ', 'LOVABLE']) {
      expect(authUiCapabilities(runtime, 'enabled')).toEqual({
        runtime: 'supabase', google: false, lovable: false,
      });
    }
  });

  test('auth route uses only project Supabase and owner-approved Bonfire sign-in', () => {
    const route = readFileSync('src/routes/auth.tsx', 'utf8');
    expect(route).toContain("import { supabase } from '@/integrations/supabase/client'");
    expect(route).toContain("import('@/lib/bonfire-signin')");
    expect(route).not.toContain("provider: 'google'");
    expect(route).not.toContain('signInWithPassword');
    expect(route).not.toContain('signUp(');
    expect(route).not.toContain('AVATAR_PRESETS');
    expect(route).toContain('Continue with Bonfire (Fedizen.net)');
    expect(route).not.toContain("integrations/lovable");
    expect(route).not.toContain('Continue with Lovable');
    expect(route).not.toContain('lovable.auth');
    expect(route).not.toContain('cloud-auth-js');
  });

  test('CLI schema migrations cannot use the retired Lovable connection URL', () => {
    const drizzle = readFileSync('drizzle.config.ts', 'utf8');
    expect(drizzle).toContain('process.env.ATLAS_DB_MIGRATION_URL');
    expect(drizzle).not.toContain('LOVABLE_DB_MIGRATION_URL');
  });
});
