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
    return mod.startSigninCheck(context.userId, redirect);
  });

export const finishSigninCheck = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ code: z.string().min(1).max(2000), state: z.string().min(1).max(200), expectedAtlasUserId: z.string().uuid() }).strict().parse(d))
  .handler(async ({ data, context }) => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    if (!enabled()) return { ok: false as const, error: 'disabled' as const };
    const claims = (context as { claims?: { email?: unknown } }).claims;
    const email = typeof claims?.email === 'string' && claims.email ? claims.email : null;
    const { finishSigninCheck: finish } = await import('./fedizen-signin-check.server');
    try { return await finish(context.userId, email, data.code, data.state); }
    catch { return { ok: false as const, error: 'client' as const }; }
  });
