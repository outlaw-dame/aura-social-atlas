import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireSupabaseAuth } from '@/integrations/supabase/auth-middleware';
import { allowedCallback, assertFedizenSessionIntent } from './fedizen-feed';
import { fedizenAcceptanceEnabled } from './bonfire-acceptance.server';

/**
 * Staging-only: the single-step sign-in check (src/lib/fedizen-signin-check.server.ts). Off wherever
 * ATLAS_FEDIZEN_ACCEPTANCE_PROBES isn't "enabled"; checked before any database or Fedizen request.
 */
const enabled = () => fedizenAcceptanceEnabled(process.env['ATLAS_FEDIZEN_ACCEPTANCE_PROBES']);

export const getSigninCheckEnabled = createServerFn({ method: 'GET' }).handler(async (): Promise<boolean> => enabled());

export const startSigninCheck = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ origin: z.string().max(200), expectedAtlasUserId: z.string().uuid() }).strict().parse(d))
  .handler(async ({ data, context }) => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    if (!enabled()) return { url: null, error: 'disabled' as const };
    const { getRequest } = await import('@tanstack/react-start/server');
    const callback = allowedCallback(data.origin, getRequest().headers.get('origin'), process.env['ATLAS_FEDIZEN_CALLBACK_ORIGINS'] ?? '');
    if (!callback) return { url: null, error: 'origin' as const };
    const mod = await import('./fedizen-signin-check.server');
    const redirect = callback.replace(/\/fedizen\/callback$/, mod.SIGNIN_CHECK_PATH);
    return mod.startSigninCheck(context.userId, redirect, context.claims.session_id);
  });

export const finishSigninCheck = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ code: z.string().min(1).max(2000), state: z.string().min(1).max(200), expectedAtlasUserId: z.string().uuid() }).strict().parse(d))
  .handler(async ({ data, context }) => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    if (!enabled()) return { ok: false as const, error: 'disabled' as const };
    const { finishSigninCheck: finish } = await import('./fedizen-signin-check.server');
    try { return await finish(context.userId, context.claims.session_id, data.code, data.state); }
    catch { return { ok: false as const, error: 'client' as const }; }
  });

export const recoverSigninCheck = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid(), proof: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().parse(d))
  .handler(async ({ data, context }) => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { getRequest } = await import('@tanstack/react-start/server');
    const origin = 'https://atlas-staging.damonoutlaw.xyz';
    if (!enabled() || getRequest().headers.get('origin') !== origin ||
        !allowedCallback(origin, origin, process.env['ATLAS_FEDIZEN_CALLBACK_ORIGINS'] ?? '')) return 'unavailable';
    try {
      const { inspectTemporaryGrant } = await import('./bonfire-grant-recovery.server');
      return await inspectTemporaryGrant(context.userId, context.claims.session_id, data.proof);
    } catch { return data.proof ? 'uncertain' : 'unavailable'; }
  });
