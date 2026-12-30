/** Authorization state is bound to the verified Atlas session and purpose.
 * The browser receives a random state; only its server-derived lookup key is
 * persisted. Never infer a Supabase session ID from browser input. */
export type FedizenOAuthPurpose = 'connect' | 'check';
const paths: Record<FedizenOAuthPurpose, string> = {
  connect: '/fedizen/callback',
  check: '/fedizen-sign-in-check',
};
export const fedizenOAuthStatePath = (purpose: FedizenOAuthPurpose) => paths[purpose];
export const fedizenOAuthStatePattern = (purpose: FedizenOAuthPurpose) => '%' + paths[purpose];

export function validFedizenOAuthCallback(uri: unknown, purpose: FedizenOAuthPurpose): boolean {
  if (typeof uri !== 'string') return false;
  try {
    const u = new URL(uri);
    return (u.protocol === 'https:' || (u.protocol === 'http:' && u.hostname === 'localhost')) &&
      !u.username && !u.password && !u.search && !u.hash && u.pathname === paths[purpose];
  } catch { return false; }
}

export async function fedizenOAuthStateKey(
  purpose: FedizenOAuthPurpose, owner: string, session: unknown, state: string,
): Promise<string | null> {
  if (!owner || typeof session !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(session) ||
      typeof state !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(state)) return null;
  const data = new TextEncoder().encode(JSON.stringify(['atlas-fedizen-oauth-state-v2', purpose, owner, session.toLowerCase(), state]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
}
