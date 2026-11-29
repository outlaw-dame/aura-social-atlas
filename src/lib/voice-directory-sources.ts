/**
 * Public directory payloads, strictly projected into Atlas Voice cards.
 * These functions never call external hosts; all requests go to fixed
 * provider endpoints in voices.server.ts, with no viewer bearer tokens.
 *
 * Directory visibility is provider-opt-in, not a claim of identity outside
 * the responding origin. Unverifiable records, remote aliases and locked
 * or bot accounts are excluded. No follower count is fabricated.
 */
import { isPublicHttpsUrl } from './article-author';
import type { Voice, VoiceCategory } from './voices';

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown, max = 1000): string | undefined => typeof v === 'string' && v.length <= max ? v : undefined;
const natural = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1_000_000_000 ? Math.floor(v) : undefined;
const name = (v: unknown, fallback: string) => {
  const raw = string(v, 220) ?? fallback;
  return raw.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || fallback;
};
const bio = (v: unknown) => (string(v, 6000) ?? '').replace(/<br\s*\/?>|<\/p>/gi, ' ')
  .replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|#39);/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
const creator = /(?:writ|blogg|author|journal|report|illustrat|artist|draw|paint|design|photograph|comic|musician|music|sing|song|film|video|stream|podcast|maker|creator|poet|fiction|editor|photog|book|\btech\b|\bfoto\b|escritor|escritora|jornalista|artista|fot[oó]graf|fot[oó]grafa|m[uú]sic[ao]|cantor|cantora|desenhista|ilustrador|illustrateur|auteur|journaliste|musicien|photographe|k[uü]nstler|fotograf|絵|漫画|音楽|写真|歌|配信|小説|イラスト|動画|作家)/i;
const username = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(v);
const safeAvatar = (v: unknown): string | undefined => typeof v === 'string' && isPublicHttpsUrl(v) ? v : undefined;

export type MisskeyProvider = { host: string; network: 'Misskey' | 'Sharkey' | 'Catodon' };
export const MISSKEY_PROVIDERS: readonly MisskeyProvider[] = [
  { host: 'misskey.io', network: 'Misskey' },
  { host: 'sharkey.world', network: 'Sharkey' },
  { host: 'comuna.social.br', network: 'Catodon' },
];

/** Misskey source: POST /api/users with sort:+follower, origin:local,
 * state:alive. Upstream filters isExplorable and suspended users before
 * returning UserDetailed. This is *not* the private /users/following API. */
export function misskeyDirectoryVoices(raw: unknown, source: MisskeyProvider): Voice[] {
  if (!Array.isArray(raw)) return [];
  const out: Voice[] = [];
  for (const item of raw.slice(0, 50)) {
    if (!obj(item) || !username(item.username) || item.host != null ||
      item.isBot === true || item.isLocked === true ||
      item.isExplorable === false || item.isSuspended === true) continue;
    const count = natural(item.followersCount);
    const description = bio(item.description);
    // Popular, active, discoverable creators; don't turn every idle or
    // blank-profile account into a recommendation.
    if (!count || count < 25 || !description || !creator.test(description)) continue;
    const handle = `@${item.username}@${source.host}`;
    out.push({
      id: `misskey-${source.host}-${item.username}`.toLowerCase(),
      name: name(item.name, item.username), handle, network: source.network,
      topic: 'Public creator', bio: description,
      url: `https://${source.host}/@${encodeURIComponent(item.username)}`,
      category: 'popular', followers: count, avatar: safeAvatar(item.avatarUrl),
    });
    if (out.length >= 12) break;
  }
  return out;
}

/** Loops own public approved-Starter-Kit top-creators response. The
 * 'total_kits' count means inclusion in kits, not followerCount. */
export function loopsDirectoryVoices(raw: unknown): Voice[] {
  const data = obj(raw) && obj(raw.data) ? raw.data : null;
  if (!data || !Array.isArray(data.top_creators)) return [];
  return data.top_creators.slice(0, 20).flatMap((item: unknown): Voice[] => {
    if (!obj(item) || !username(item.username)) return [];
    // MySQL COUNT(*) can serialize to a decimal string. The provider
    // counts approved Starter Kit inclusion, never account followers.
    const kits = typeof item.total_kits === 'string' && /^[0-9]{1,7}$/.test(item.total_kits)
      ? Number(item.total_kits) : natural(item.total_kits);
    if (!kits || kits < 1) return [];
    const user = item.username;
    return [{
      id: `loops-${user}`.toLowerCase(),
      name: name(item.name ?? item.display_name, user), handle: `@${user}@loops.video`,
      network: 'Loops', topic: 'Featured short-video creator', bio: 'A creator featured in approved Loops Starter Kits.',
      url: `https://loops.video/@${encodeURIComponent(user)}`,
      category: 'video', avatar: safeAvatar(item.avatar),
    }];
  }).slice(0, 5);
}

/** Pixelfed's documented anonymous profile directory. Unlike the token-
 * gated popular accounts endpoint, GET /api/landing/v1/directory returns
 * public profile cards without an OAuth token. Parse only the first page;
 * do not blindly follow provider-supplied opaque cursor URLs. */
export const PIXELFED_DIRECTORY_HOST = 'pixelfed.social';
export function pixelfedDirectoryVoices(raw: unknown): Voice[] {
  if (!obj(raw) || !Array.isArray(raw.data)) return [];
  const out: Voice[] = [];
  for (const item of raw.data.slice(0, 40)) {
    if (!obj(item) || !username(item.username)) continue;
    const url = string(item.url, 2048);
    if (!isPublicHttpsUrl(url) || new URL(url).hostname.toLowerCase() !== PIXELFED_DIRECTORY_HOST ||
      new URL(url).pathname.replace(/\/$/, '') !== `/${item.username}`) continue;
    const followers = natural(item.followers_count);
    const posts = natural(item.statuses_count);
    if ((followers ?? 0) < 25 || (posts ?? 0) < 3) continue;
    const description = bio(item.bio);
    if (!description || !creator.test(description)) continue;
    const handle = `@${item.username}@${PIXELFED_DIRECTORY_HOST}`;
    out.push({
      id: `pixelfed-${item.username}`.toLowerCase(),
      name: name(item.name, item.username), handle,
      network: 'Pixelfed', topic: 'Photography and visual art',
      bio: description, url, category: 'popular', followers,
      avatar: safeAvatar(item.avatar),
    });
    if (out.length >= 10) break;
  }
  return out;
}

export type MastodonDirectory = { host: string; category: VoiceCategory };
export const MASTODON_DIRECTORIES: readonly MastodonDirectory[] = [
  { host: 'mastodon.art', category: 'popular' },
  { host: 'wandering.shop', category: 'writer' },
];

/** GET /api/v1/directory?limit=40&order=active&local=true is the
 * *opted-in* directory, not a search over private/locked accounts. */
export function mastodonDirectoryVoices(raw: unknown, source: MastodonDirectory): Voice[] {
  if (!Array.isArray(raw)) return [];
  const result: Voice[] = [];
  for (const item of raw.slice(0, 50)) {
    if (!obj(item) || !username(item.username) || item.bot === true ||
      item.locked === true || item.discoverable === false || item.group === true) continue;
    const url = string(item.url, 2048);
    if (!isPublicHttpsUrl(url) || new URL(url).hostname.toLowerCase() !== source.host) continue;
    const acct = string(item.acct, 320);
    if (!acct || acct.toLowerCase() !== item.username.toLowerCase()) continue; // local only
    const description = bio(item.note);
    const followers = natural(item.followers_count);
    if (!description || !creator.test(description) || (followers ?? 0) < 30) continue;
    const user = item.username;
    result.push({
      id: `directory-${source.host}-${user}`.toLowerCase(),
      name: name(item.display_name, user), handle: `@${user}@${source.host}`,
      url, network: 'Mastodon', topic: 'Active public creator', bio: description,
      category: source.category, followers, avatar: safeAvatar(item.avatar),
    });
    if (result.length >= 12) break;
  }
  return result;
}
