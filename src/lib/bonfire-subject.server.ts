import { BONFIRE_PROVIDER } from './bonfire-auth';
import { FEDIZEN } from './fedizen-feed';

export function verifiedBonfireSubject(identities: readonly { provider: string; identity_data?: Record<string, unknown> }[] | null | undefined): string | null {
  const matched = identities?.filter(i => i.provider === BONFIRE_PROVIDER);
  if (matched?.length !== 1) return null;
  const data = matched[0].identity_data;
  return data?.iss === FEDIZEN && typeof data.sub === 'string' && data.sub.length > 0 &&
    data.sub.length <= 256 && !/[\x00-\x1f\x7f]/.test(data.sub) ? data.sub : null;
}

export async function signedInBonfireSubject(owner: string): Promise<string | null> {
  const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
  const { data, error } = await supabaseAdmin.auth.admin.getUserById(owner);
  return !error && data.user?.id === owner ? verifiedBonfireSubject(data.user.identities) : null;
}
