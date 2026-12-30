import { z } from 'zod';
import { FEDIZEN, hasScope } from './fedizen-feed';
import { readBoundedFedizenJson } from './fedizen-bounded-json';
import { FEDIZEN_USER_AGENT } from './fedizen-http';
import { SINGLE_SIGNIN_SCOPE } from './fedizen-oidc.server';
import { checkClientId } from './fedizen-signin-check.server';
import { signedInBonfireSubject } from './bonfire-subject.server';
import { connectionFor, verifyFedizenReadGrant } from './fedizen.server';
import { beginOwnerReadBatch } from './fedizen-owner-batch-witness.server';
import { withOwnerReadDispatch } from './owner-read-dispatch.server';
import { capturedRequestSession } from '@/integrations/supabase/request-session.server';
import { accountKey, grantSha256, noteRateLimited, waitLeft } from './fedizen-rate-limit';
import { fedizenInstanceBudget } from './fedizen-instance-budget';
import { reserveFedizenBudget, spendFedizenBudget, noteSharedFedizenRateLimited } from './fedizen-shared-budget.server';

const row = z.object({
  id: z.string().uuid(), created_at: z.string().datetime({offset:true}), scope: z.string().max(512),
  application: z.object({ id: z.string().min(1), redirect_uris: z.array(z.string()).max(16) }).nullable(),
});
const list = z.array(row).max(40);
const callback = 'https://atlas-staging.damonoutlaw.xyz/fedizen-sign-in-check';
// #490: one incident only. Do not generalize to "latest" or display names.
export function recoveryMatch(input: unknown, client: string) {
  const parsed = list.safeParse(input);
  if (!parsed.success) return 'unsupported' as const;
  const rows = parsed.data;
  if (rows.length >= 40 || rows.some(r => !r.application) || new Set(rows.map(r => r.id)).size !== rows.length)
    return 'incomplete' as const;
  const matches = rows.filter(r => r.application?.id === client);
  if (!matches.length) return 'absent' as const;
  const t = matches[0];
  if (matches.length !== 1 || !t || t.application?.redirect_uris.length !== 1 ||
      t.application.redirect_uris[0] !== callback ||
      t.scope.trim().split(/\s+/).sort().join(' ') !== SINGLE_SIGNIN_SCOPE.split(' ').sort().join(' ') ||
      !(Date.parse(t.created_at) >= Date.parse('2026-12-30T15:50:09Z') &&
        Date.parse(t.created_at) < Date.parse('2026-12-30T15:50:39Z'))) return 'ambiguous' as const;
  return t;
}

export async function inspectTemporaryGrant(owner: string, sessionId: unknown, proof?: string) {
  const session = capturedRequestSession(owner);
  if (!session || typeof sessionId !== 'string' || !sessionId || !await session()) return 'unavailable';
  const { supabaseAdmin: db } = await import('@/integrations/supabase/client.server');
  const grant = await connectionFor(db, owner);
  if (!grant || !grant.cache_generation || !hasScope(grant.scope, 'read')) return 'connection';
  const batch = await beginOwnerReadBatch(owner, grant, undefined, true);
  if (!batch) return 'unavailable';
  const client = await checkClientId(callback);
  const subject = await signedInBonfireSubject(owner);
  if (!client || !subject) return 'unavailable';
  const token = grant.access_token;
  const key = await accountKey(token);
  return withOwnerReadDispatch(owner, grant, batch, async () => {
    if (!await batch.mayPublish() || !await verifyFedizenReadGrant(token, fetch, subject)) return 'unavailable';
    async function request(target?: string): Promise<ReturnType<typeof recoveryMatch> | 'missing' | 'denied' | 'unavailable'> {
      if (!client || !batch) throw Error('Unavailable');
      const slot = target ? null : await reserveFedizenBudget('rest', 'ordinary', fedizenInstanceBudget);
      if (target ? !await spendFedizenBudget('rest', fedizenInstanceBudget) : !slot) return 'unavailable';
      let response: Response;
      try {
        if (!await (target ? batch.mayWrite() : batch.mayPublish()) ||
            waitLeft(key) > 0 || fedizenInstanceBudget.isCoolingDown()) throw Error('Unavailable');
        slot?.commit();
        response = await fetch(FEDIZEN + '/api/v1/tokens' + (target ? '/' + target + '/invalidate' : '?limit=40'), {
          method: target ? 'POST' : 'GET', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(6000),
          headers: { authorization: 'Bearer ' + token, accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
        });
      } finally { slot?.cancel(); }
      if (response.status === 429) await noteSharedFedizenRateLimited('rest', noteRateLimited(key, response.headers.get('retry-after')), fedizenInstanceBudget);
      if (response.status !== 200 || !response.headers.get('content-type')?.includes('application/json')) {
        await response.body?.cancel().catch(() => {});
        return response.status === 404 ? 'missing' : response.status === 403 || response.status === 401 ? 'denied' : 'unavailable';
      }
      if (!target && /rel="?next/i.test(response.headers.get('link') ?? '')) {
        await response.body?.cancel().catch(() => {});
        return 'incomplete';
      }
      const data = await readBoundedFedizenJson(response, 131072);
      return target ? recoveryMatch([data], client) : recoveryMatch(data, client);
    }
    const found = await request();
    if (!await batch.mayPublish()) return 'unavailable';
    if (typeof found === 'string') return found;
    const digest = await grantSha256(JSON.stringify([owner, sessionId, grant.cache_generation, client, found.id, found.created_at]));
    if (!proof) return { proof: digest };
    if (proof !== digest || !hasScope(grant.scope, 'write') || await checkClientId(callback) !== client ||
        await signedInBonfireSubject(owner) !== subject) return 'unavailable';
    // No retries. The UUID comes only from a fresh, validated provider response.
    const result = await request(found.id);
    if (typeof result === 'string' || result.id !== found.id || !await batch.mayWrite()) return 'uncertain';
    const after = await request();
    return after === 'absent' && await batch.mayPublish() ? 'removed' : 'uncertain';
  });
}
