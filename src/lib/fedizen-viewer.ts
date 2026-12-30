/**
 * Presentation-only projection of the connected account returned by Fedizen's
 * authenticated Mastodon-compatible verify_credentials endpoint.
 *
 * The verified resource profile is never derived from OIDC metadata. The
 * server checks its handle against the stored delegated-grant owner. The
 * separate sign-in presentation below is never used for resource access.
 */
import { isPublicHttpsUrl } from './article-author';

export type FedizenViewer = {
  /** Fedizen's id for the account (Mastodon API), for reading its own posts. */
  id: string;
  handle: string;
  name: string;
  avatar: string | null;
  header: string | null;
  profileUrl: string | null;
  followers: number | null;
  following: number | null;
  posts: number | null;
};

function httpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || /[\s\x00-\x1f]/.test(raw) || !isPublicHttpsUrl(raw)) return null;
  return new URL(raw).toString();
}

function count(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= 1_000_000_000 ? raw : null;
}

function displayName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const name = raw.trim();
  return name && name.length <= 200 && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(name) ? name : fallback;
}

export function parseFedizenViewer(payload: unknown): FedizenViewer | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const a = payload as Record<string, unknown>;
  if (typeof a.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(a.id)) return null;
  if (typeof a.acct !== 'string') return null;
  const acct = a.acct.replace(/^@/, '').trim();
  if (!/^[a-z0-9_.-]{1,64}(?:@fedizen\.net)?$/i.test(acct)) return null;
  const localName = acct.split('@')[0];
  const handle = '@' + localName + '@fedizen.net';
  const avatar = httpsUrl(a.avatar);
  const header = httpsUrl(a.header);
  const profileUrl = httpsUrl(a.url);
  const placeholder = avatar && new URL(avatar).hostname === 'fedizen.net' &&
    new URL(avatar).pathname === '/images/avatar.png';
  return {
    id: a.id,
    handle,
    name: displayName(a.display_name, localName),
    avatar: placeholder ? null : avatar,
    header,
    profileUrl: profileUrl && new URL(profileUrl).hostname === 'fedizen.net' ? profileUrl : null,
    followers: count(a.followers_count),
    following: count(a.following_count),
    posts: count(a.statuses_count),
  };
}

type ProviderIdentity = { provider: string; identity_data?: Record<string, unknown> };

/** Memory-only portrait cache key: exact active Atlas session, Fedizen issuer
 * subject, and canonical sign-in handle. Nothing here confers API access. */
export function fedizenPortraitCacheKey(
  owner: string | undefined, sessionMarker: string | null, identities: readonly ProviderIdentity[] | null | undefined,
): readonly ['fedizen-signin-portrait', string, string, string, string] | null {
  if (!owner || !sessionMarker) return null;
  const matches = identities?.filter(i => i.provider === 'custom:app-oidc');
  if (matches?.length !== 1) return null;
  const claims = matches[0]?.identity_data;
  const identity = fedizenSignInIdentity(identities);
  const sub = claims?.sub;
  if (!identity || claims?.iss !== 'https://fedizen.net' ||
      typeof sub !== 'string' || !sub || sub.length > 256 || /[\x00-\x1f]/.test(sub)) return null;
  return ['fedizen-signin-portrait', owner, sessionMarker, sub, identity.handle.toLowerCase()];
}

/** A disabled observer keeps this memory alive while the account UI is mounted,
 * without any provider request, focus refetch, retry, or polling. */
export function fedizenPortraitQueryOptions(key: ReturnType<typeof fedizenPortraitCacheKey>) {
  return {
    queryKey: key ?? ['fedizen-signin-portrait', 'no-session'] as const,
    queryFn: async (): Promise<string | null> => null,
    enabled: false as const,
    staleTime: Infinity,
  };
}

/** Only a public avatar from the exact matching grant-verified actor may be
 * kept as the sign-in portrait. A current missing avatar is authoritative. */
export function matchingFedizenPortrait(
  viewer: Pick<FedizenViewer, 'handle' | 'avatar'>, key: ReturnType<typeof fedizenPortraitCacheKey>,
): string | null {
  return key && viewer.handle.toLowerCase() === key[4] ? httpsUrl(viewer.avatar) : null;
}

/**
 * Presentation only: use the one Fedizen OIDC identity supplied by Supabase,
 * never editable user_metadata, email, an Atlas profile, or a generated avatar.
 * OIDC identity does not establish a delegated API grant or profile authority.
 */
export function fedizenSignInIdentity(identities: readonly ProviderIdentity[] | null | undefined): Pick<FedizenViewer, 'name' | 'handle' | 'avatar'> | null {
  const matching = identities?.filter(i => i.provider === 'custom:app-oidc');
  if (matching?.length !== 1) return null;
  const data = matching[0]?.identity_data;
  if (!data || (data.iss !== undefined && data.iss !== 'https://fedizen.net')) return null;
  const username = typeof data.preferred_username === 'string'
    ? /^@?([a-z0-9_.-]{1,64})(?:@fedizen\.net)?$/i.exec(data.preferred_username.trim())?.[1]
    : null;
  if (!username) return null;
  const picture = httpsUrl(data.picture);
  const avatar = picture && new URL(picture).hostname === 'fedizen.net' &&
    new URL(picture).pathname === '/images/avatar.png' ? null : picture;
  return { name: displayName(data.name, username), handle: '@' + username + '@fedizen.net', avatar };
}

/**
 * The verified resource profile remains authoritative for its grant. During
 * loading, suspension, errors or missing consent, show only the provider's
 * sign-in presentation (or neutral identity), not a second local account.
 */
export function fedizenIdentityPresentation(
  viewer: Pick<FedizenViewer, 'name' | 'handle' | 'avatar'> | null,
  identities?: readonly ProviderIdentity[] | null,
): Pick<FedizenViewer, 'name' | 'handle' | 'avatar'> {
  if (viewer) return { name: viewer.name, handle: viewer.handle, avatar: viewer.avatar };
  return fedizenSignInIdentity(identities) ?? { name: 'Bonfire account', handle: '', avatar: null };
}

/** Detect a Fedizen-linked Auth subject; not evidence of a resource grant. */
export function signedInThroughFedizen(user: {
  app_metadata?: { provider?: string; providers?: string[] };
  identities?: { provider: string }[];
} | null | undefined): boolean {
  return !!user && (user.app_metadata?.provider === 'custom:app-oidc' ||
    user.app_metadata?.providers?.includes('custom:app-oidc') === true ||
    user.identities?.some(identity => identity.provider === 'custom:app-oidc') === true);
}

/**
 * Bonfire sometimes returns its generic /images/avatar.png for a real actor.
 * Resolve only the verified account's own ActivityPub actor and require the
 * expected username and same Fedizen host before accepting an icon.
 */
export function avatarFromVerifiedFedizenActor(viewer: FedizenViewer, rawActor: unknown): string | null {
  if (!viewer.profileUrl || !rawActor || typeof rawActor !== 'object' || Array.isArray(rawActor)) return null;
  const actor = rawActor as Record<string, unknown>;
  const id = httpsUrl(actor.id);
  if (!id || new URL(id).hostname !== 'fedizen.net') return null;
  const username = actor.preferredUsername;
  if (typeof username !== 'string' || username.toLowerCase() !== viewer.handle.slice(1).split('@')[0].toLowerCase()) return null;
  const icon = Array.isArray(actor.icon) ? actor.icon[0] : actor.icon;
  const url = typeof icon === 'string' ? icon :
    icon && typeof icon === 'object' && !Array.isArray(icon) ? (icon as { url?: unknown }).url : null;
  const avatar = httpsUrl(url);
  return avatar && !(new URL(avatar).hostname === 'fedizen.net' &&
    new URL(avatar).pathname === '/images/avatar.png') ? avatar : null;
}
