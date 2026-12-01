/**
 * Atlas authentication is backed by its configured Supabase project.
 *
 * Railway/independent deployments are the only supported app runtime.
 * A missing build-time flag MUST NOT silently select a retired Lovable
 * identity bridge. Unknown/old settings disable third-party options,
 * while email/password + Bonfire OIDC keep using the configured Supabase.
 */
export type AtlasAuthRuntime = 'supabase';
export type AuthUiCapabilities = {
  runtime: AtlasAuthRuntime;
  google: boolean;
  lovable: false;
};

export function authUiCapabilities(
  runtime: string | undefined,
  googleEnabled: string | undefined,
): AuthUiCapabilities {
  // No implicit Google grant: only a deliberate provider enablement on the
  // currently configured Supabase project can display it.
  const supported = runtime === undefined || runtime === 'supabase';
  return {
    runtime: 'supabase',
    google: supported && googleEnabled === 'enabled',
    lovable: false,
  };
}
