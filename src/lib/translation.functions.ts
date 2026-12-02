import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireSupabaseAuth } from '@/integrations/supabase/auth-middleware';
import { API_KEY } from './intelligence/providers';
import type { DeeplProblem } from './translation/deepl.server';

/**
 * Translation through the person's own services (lib/translation). On-device translation never reaches these.
 * - DeepL: the key is checked with DeepL (its usage), then kept encrypted in Atlas's key vault, shown again only as its
 *   last four characters, and sent nowhere but DeepL.
 * - The person's AI provider (Intelligence) translates through intelligence.functions.ts' key and settings.
 * The browser sends only posts that may leave the device (public or unlisted; lib/translation/plan.ts decides).
 */
export type TranslateProblem = DeeplProblem | 'not-configured' | 'no-key' | 'storage';
export type TranslationKeys = { serverKeys: boolean; deepl: { hint: string; plan: 'free' | 'pro'; used?: number; limit?: number } | null };

const Uid = z.string().uuid();
const DEEPL_KEY = z.string().trim().regex(API_KEY);
const TAG = z.string().regex(/^[A-Za-z]{2,3}(-[A-Za-z]{2,4})?$/);
/** One request: at most 50 texts and 100,000 characters (DeepL takes 128 KiB). */
const Texts = z.array(z.string().max(20_000)).min(1).max(50).refine(t => t.reduce((n, x) => n + x.length, 0) <= 100_000, 'too-long');

function sameSession(expected: string, actual: string) {
  if (expected !== actual) throw new Error('Atlas session changed. Sign in again before continuing.');
}

async function problemOf(e: unknown): Promise<TranslateProblem> {
  const { DeeplError } = await import('./translation/deepl.server');
  const { VaultError } = await import('./intelligence/vault.server');
  if (e instanceof DeeplError) return e.code;
  if (e instanceof VaultError) return e.code === 'unreadable' ? 'bad-key' : e.code;
  return 'unavailable';
}

/** Which translation keys the person has, with DeepL's usage for the period when DeepL answers. */
export const getTranslationKeys = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<TranslationKeys> => {
    const { vaultReady, serviceKey } = await import('./intelligence/vault.server');
    const serverKeys = await vaultReady().catch(() => false);
    if (!serverKeys) return { serverKeys, deepl: null };
    try {
      const k = await serviceKey(context.userId, 'deepl');
      if (!k) return { serverKeys, deepl: null };
      const { deeplPlan, deeplUsage } = await import('./translation/deepl.server');
      const usage = await deeplUsage(k.key).catch(() => null);
      return { serverKeys, deepl: { hint: k.hint, plan: deeplPlan(k.key), ...(usage ? { used: usage.used, limit: usage.limit } : {}) } };
    } catch {
      return { serverKeys, deepl: null };
    }
  });

/** Checks a DeepL key with DeepL, then keeps it. */
export const saveDeeplKey = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: Uid, key: DEEPL_KEY }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { error: TranslateProblem }> => {
    sameSession(data.expectedAtlasUserId, context.userId);
    try {
      const { vaultReady, storeServiceKey } = await import('./intelligence/vault.server');
      if (!(await vaultReady())) return { error: 'not-configured' };
      const { deeplUsage } = await import('./translation/deepl.server');
      await deeplUsage(data.key);
      const { keyHint } = await import('./intelligence/providers');
      await storeServiceKey(context.userId, 'deepl', data.key, keyHint(data.key));
      return { ok: true };
    } catch (e) {
      return { error: await problemOf(e) };
    }
  });

export const removeDeeplKey = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: Uid }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true } | { error: TranslateProblem }> => {
    sameSession(data.expectedAtlasUserId, context.userId);
    try {
      const { forgetServiceKey } = await import('./intelligence/vault.server');
      await forgetServiceKey(context.userId, 'deepl');
      return { ok: true };
    } catch (e) {
      return { error: await problemOf(e) };
    }
  });

/** Translates texts with the person's DeepL key. */
export const translateWithDeepl = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: Uid, texts: Texts, target: z.string().regex(/^[A-Z]{2}(-[A-Z]{2,4})?$/), source: z.string().regex(/^[A-Z]{2}$/).optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ texts: string[]; detected?: string } | { error: TranslateProblem }> => {
    sameSession(data.expectedAtlasUserId, context.userId);
    try {
      const { serviceKey } = await import('./intelligence/vault.server');
      const k = await serviceKey(context.userId, 'deepl');
      if (!k) return { error: 'no-key' };
      const { deeplTranslate } = await import('./translation/deepl.server');
      return await deeplTranslate(k.key, { texts: data.texts, target: data.target, ...(data.source ? { source: data.source } : {}) });
    } catch (e) {
      return { error: await problemOf(e) };
    }
  });

/** Translates texts with the person's AI provider (Intelligence must be on, with a key on Atlas's server). */
export const translateWithAi = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: Uid, texts: Texts, target: TAG, source: TAG.optional() }).parse(d))
  .handler(async ({ data, context }): Promise<{ texts: string[]; detected?: string } | { error: TranslateProblem }> => {
    sameSession(data.expectedAtlasUserId, context.userId);
    try {
      const store = await import('./intelligence/store.server');
      const { translateTexts } = await import('./intelligence/tasks');
      const r = await store.withAi(context.userId, 'main', (c, model) => translateTexts(c, model, { texts: data.texts, target: data.target, ...(data.source ? { source: data.source } : {}) }));
      if ('problem' in r) return { error: r.problem === 'not-ready' ? 'no-key' : 'unavailable' };
      return r.value;
    } catch (e) {
      return { error: await problemOf(e) };
    }
  });
/**
 * Resolve missing visibility only for a manually requested translation.
 * A fixed Fedizen Status is freshly re-read, its explicit public/unlisted
 * audience checked, and its COMPLETE translation payload compared by digest.
 * We never trust client-supplied visibility, URLs or a status content snippet;
 * private bodies and OAuth tokens are neither returned nor logged.
 */
export const verifyPublicTranslationPost = createServerFn({ method: 'POST' })
  .middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({
    expectedAtlasUserId: Uid,
    statusId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict().parse(d))
  .handler(async ({ data, context }): Promise<{ status: 'verified' | 'not-public' | 'unverified' | 'changed' | 'unavailable' | 'not-connected' }> => {
    sameSession(data.expectedAtlasUserId, context.userId);
    try {
      const { tokenFor, fedizenGet } = await import('./fedizen.server');
      const grant = await tokenFor(context.userId);
      if (!grant?.access_token) return { status: 'not-connected' };
      const { ownerPersonalRead } = await import('./owner-personal-read.server');
      const authorized = await ownerPersonalRead<{ status: 'verified' | 'not-public' | 'unverified' | 'changed' | 'unavailable' | 'not-connected' }>(context.userId, grant, async () => {
      const response = await fedizenGet(grant.access_token, `/api/v1/statuses/${data.statusId}`,
        { freshProvider: true });
      if (response.status !== 200) return { status: 'unavailable' };
      const { fromStatuses } = await import('./fedizen-feed');
      const { proveCurrentPublicTranslation } = await import('./translation/public-proof');
      const post = fromStatuses(response.data as never)[0];
      return { status: await proveCurrentPublicTranslation(post, data.statusId, data.digest) };
      });
      return authorized.ok ? authorized.value : { status: 'unavailable' };
    } catch {
      return { status: 'unavailable' };
    }
  });

/**
 * Whether the *connected* instance advertises translation. This is NOT
 * inferred from a remote author's domain: Atlas cannot send its Fedizen
 * OAuth bearer to arbitrary origin servers. Some implementations support
 * the translate route without advertising it, so "unknown" means try only
 * on an explicit user tap, never a background probe of every status.
 */
export const getInstanceTranslationSupport = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<{ status: 'available' | 'disabled' | 'unknown' | 'not-connected' }> => {
    try {
      const { tokenFor, fedizenGet } = await import('./fedizen.server');
      const conn = await tokenFor(context.userId);
      if (!conn?.access_token) return { status: 'not-connected' };
      const { ownerPersonalRead } = await import('./owner-personal-read.server');
      const authorized = await ownerPersonalRead<{ status: 'available' | 'disabled' | 'unknown' | 'not-connected' }>(context.userId, conn, async () => {
      const result = await fedizenGet(conn.access_token, '/api/v2/instance');
      if (result.status !== 200) return { status: 'unknown' };
      const { instanceTranslationCapability } = await import('./translation/instance-capability');
      return { status: instanceTranslationCapability(result.data[0]) };
      });
      return authorized.ok ? authorized.value : { status: 'unknown' };
    } catch { return { status: 'unknown' }; }
  });

/** User-consented, instance-mediated translation using Mastodon-compatible
 * POST /statuses/:id/translate. The only external destination is the fixed
 * Fedizen host the person is currently connected to. The server verifies
 * current provider visibility and exact source content (SHA-256 of the HTML
 * units) before asking Fedizen to translate, then checks that evidence again
 * before returning the translated representation. No post body is accepted
 * from the browser or forwarded to a foreign instance.
 *
 * A future Bonfire flavor can implement this API through its existing
 * translation extension; the current instance need not support it yet.
 */
export const translateWithInstance = createServerFn({ method: 'POST' })
  .middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({
    expectedAtlasUserId: Uid,
    statusId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    target: z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z]{2,8})?$/).max(16),
  }).strict().parse(d))
  .handler(async ({ data, context }): Promise<
    { patch: import('./translation/instance').InstanceTranslationPatch; detected?: string; provider?: string } |
    { error: 'not-connected' | 'not-public' | 'changed' | 'unverified' | 'unsupported-instance' | 'unsupported-language' | 'rate-limited' | 'unavailable' }
  > => {
    sameSession(data.expectedAtlasUserId, context.userId);
    try {
      const { tokenFor, fedizenGet, fedizenTranslateStatus } = await import('./fedizen.server');
      const grant = await tokenFor(context.userId);
      if (!grant?.access_token) return { error: 'not-connected' };
      const { ownerPersonalRead } = await import('./owner-personal-read.server');
      const authorized = await ownerPersonalRead<{ patch: import('./translation/instance').InstanceTranslationPatch; detected?: string; provider?: string } | { error: 'not-connected' | 'not-public' | 'changed' | 'unverified' | 'unsupported-instance' | 'unsupported-language' | 'rate-limited' | 'unavailable' }>(context.userId, grant, async () => {
      // A forged direct server-function request must not bypass the UI's
      // disabled-instance guard. /api/v2/instance has a bounded, per-owner,
      // 10-minute read cache, so manual taps do not introduce an additional
      // Fedizen network request per status when capability is known.
      // Unknown/unadvertised capability is allowed only on this explicit
      // authenticated POST; the private/public source proof remains mandatory.
      const capability = await fedizenGet(grant.access_token, '/api/v2/instance');
      const { instanceTranslationAdmission } = await import('./translation/instance-capability');
      const admission = instanceTranslationAdmission(capability);
      if (admission !== 'allow') return { error: admission };
      const { fromStatuses } = await import('./fedizen-feed');
      const { proveCurrentPublicTranslation } = await import('./translation/public-proof');
      const check = async () => {
        const response = await fedizenGet(grant.access_token, `/api/v1/statuses/${data.statusId}`,
          { freshProvider: true });
        if (response.status !== 200) return { result: 'unavailable' as const };
        const post = fromStatuses(response.data as never)[0];
        const result = await proveCurrentPublicTranslation(post, data.statusId, data.digest);
        return { result, post };
      };
      const before = await check();
      if (before.result !== 'verified') return {
        error: before.result === 'not-public' ? 'not-public'
          : before.result === 'unverified' ? 'unverified'
          : before.result === 'changed' ? 'changed' : 'unavailable',
      };
      const translated = await fedizenTranslateStatus(grant.access_token, data.statusId, data.target);
      if (translated.status !== 200) {
        // Mastodon uses 403 both for now-private posts AND for language
        // pairs the configured backend does not support. A 404 can mean a
        // deleted status OR an unimplemented route (Bonfire). Recheck once,
        // bounded by the ordinary Fedizen budget, before naming the cause.
        if (translated.status === 403 || translated.status === 404) {
          const current = await check();
          if (current.result !== 'verified') return {
            error: current.result === 'not-public' ? 'not-public'
              : current.result === 'changed' ? 'changed'
              : current.result === 'unverified' ? 'unverified' : 'unavailable',
          };
          return { error: translated.status === 403 ? 'unsupported-language' : 'unsupported-instance' };
        }
        return {
          error: translated.status === 429 ? 'rate-limited'
            : translated.status === 405 || translated.status === 501 ? 'unsupported-instance'
            : translated.status === 422 ? 'unsupported-language'
            : translated.status === 401 ? 'not-connected' : 'unavailable',
        };
      }
      const { instanceTranslationPatch } = await import('./translation/instance');
      const result = instanceTranslationPatch(before.post!, translated.data, data.target);
      if (!result) return { error: 'unavailable' };
      // A provider edit, delete or visibility change between our status GET
      // and its translation POST must never publish a mismatched translation.
      // This costs a bounded third REST request on manual instance taps only.
      const after = await check();
      if (after.result !== 'verified') return {
        error: after.result === 'not-public' ? 'not-public'
          : after.result === 'unverified' ? 'unverified'
          : after.result === 'changed' ? 'changed' : 'unavailable',
      };
      return result;
      });
      return authorized.ok ? authorized.value : { error: 'unavailable' };
    } catch { return { error: 'unavailable' }; }
  });
