/** Source-aware moderation boundary for Spotlight. Pure; never uses a public cache
 * for per-account decisions. "Provider" is a publisher, not an account origin.
 */
import type { FilterablePost } from './content-filter';
import { combineSpotlight, type BonfireArticle, type SpotlightItem } from './spotlight';

export type SpotlightModeration = {
  blockedHandles: string[];
  mutedHandles: string[];
  blockedIds: string[];
  mutedIds: string[];
  /** The deployed Bonfire API does not yet expose the user's instance blocks.
   * Without that list, remote actors must not be promoted into Spotlight.
   */
  domainCoverage: 'complete' | 'unavailable';
  blockedDomains: string[];
};

export function normalizedAccount(raw: string): string | null {
  const value = raw.trim().replace(/^@/, '').toLowerCase();
  const parts = value.split('@');
  if (!parts[0] || parts.length > 2 || /[\s/#?]/.test(value)) return null;
  const host = parts[1] ?? 'fedizen.net';
  if (!/^[a-z0-9.-]+$/.test(host) || !host.includes('.') || host.startsWith('.') || host.endsWith('.')) return null;
  return `${parts[0]}@${host}`;
}
/** Everyone a moderation snapshot blocks or mutes, normalized (user@host), sorted and without repeats. */
export function hiddenAccountsOf(m: Pick<SpotlightModeration, 'blockedHandles' | 'mutedHandles'>): string[] {
  const out = new Set<string>();
  for (const h of [...m.blockedHandles, ...m.mutedHandles]) { const n = normalizedAccount(h); if (n) out.add(n); }
  return [...out].sort();
}
export function accountHost(raw: string): string | null {
  const account = normalizedAccount(raw);
  return account ? account.slice(account.lastIndexOf('@') + 1) : null;
}
export function domainBlocked(host: string, domains: readonly string[]): boolean {
  const lower = host.toLowerCase().replace(/\.$/, '');
  return domains.some(domain => lower === domain || lower.endsWith(`.${domain}`));
}

/** Never mistake publisher attribution for knowledge of who shared the link.
 * A link with no identified source actor is NOT safe to place in a user's Spotlight.
 * Every known contributing actor must pass the same moderation boundary.
 */
/** Apply account blocks, mutes and domain coverage to the raw contributors
 * before any grouped card can inherit blocked text or suppress a safe URL. */
/** Compile once per batch, not once per card. No global policy cache: the
 * caller owns the snapshot and its invalidation/authorization lifetime. */
export function compileDiscoveryModeration(moderation: SpotlightModeration) {
  const blocked = new Set(hiddenAccountsOf(moderation));
  const bannedIds = new Set([...moderation.blockedIds, ...moderation.mutedIds]);
  const domains = new Set(moderation.blockedDomains);
  const complete = moderation.domainCoverage === 'complete';
  function permitsAccount(raw: string): boolean {
    const acct = normalizedAccount(raw);
    if (!acct || blocked.has(acct)) return false;
    const host = acct.slice(acct.lastIndexOf('@') + 1);
    if (!complete && host !== 'fedizen.net') return false;
    // Match exact domains or parents; never suffix-match unrelated hosts.
    let domain = host;
    while (domain) {
      if (domains.has(domain)) return false;
      const dot = domain.indexOf('.');
      if (dot === -1) break;
      domain = domain.slice(dot + 1);
    }
    return true;
  }
  function allowsSources(
    inputSources: SpotlightItem['sourceAccounts'], sourceComplete: SpotlightItem['sourceComplete'],
  ): boolean {
    const sources = inputSources ?? [];
    if (sourceComplete === false || !sources.length) return false;
    for (const source of sources) {
      const acct = normalizedAccount(source.handle);
      if (!acct || !permitsAccount(acct) || (source.id && bannedIds.has(source.id))) return false;
      const host = acct.slice(acct.lastIndexOf('@') + 1);
      // A short handle cannot establish local origin without its canonical actor URL.
      try {
        const actor = new URL(source.actorUrl ?? '');
        if (actor.protocol !== 'https:' || actor.username || actor.password || actor.port ||
            actor.hostname.toLowerCase() !== host) return false;
      } catch { return false; }
    }
    return true;
  }
  function allowsItem(item: SpotlightItem): boolean {
    if (!allowsSources(item.sourceAccounts, item.sourceComplete)) return false;
    const attributedAuthor = item.authorAccount?.acct;
    return !attributedAuthor || permitsAccount(attributedAuthor);
  }
  return { allowsSources, allowsItem };
}

export function allowedSpotlightSources(
  inputSources: SpotlightItem['sourceAccounts'], sourceComplete: SpotlightItem['sourceComplete'],
  moderation: SpotlightModeration,
): boolean {
  return compileDiscoveryModeration(moderation).allowsSources(inputSources, sourceComplete);
}

export function allowedSpotlightItem(item: SpotlightItem, moderation: SpotlightModeration): boolean {
  return compileDiscoveryModeration(moderation).allowsItem(item);
}

/** Confirm a native Article's author is a real source actor before owner
 * moderation. GraphQL may provide a *bare* username for a remote author, and
 * Bonfire's public byline helper maps bare names to Fedizen by default.
 * Remote provenance is accepted only with an explicit user@host handle matching
 * the canonical HTTPS actor host; it remains HIDDEN without owner domain-block
 * coverage in allowedSpotlightItem(). */
export function verifiedBonfireArticleSource(
  article: Pick<BonfireArticle, 'handle' | 'authorUrl'>,
  author: SpotlightItem['authorAccount'],
): Pick<SpotlightItem, 'sourceAccounts' | 'sourceComplete'> {
  const missing: Pick<SpotlightItem, 'sourceAccounts' | 'sourceComplete'> = {
    sourceAccounts: [], sourceComplete: false,
  };
  const acct = author?.acct && normalizedAccount(author.acct);
  if (!acct || !article.authorUrl || author?.url !== article.authorUrl) return missing;
  const host = accountHost(acct);
  const raw = article.handle?.replace(/^@/, '') ?? '';
  // Bare usernames are local only if the independently verified actor host
  // really is Fedizen. Remote actors need an explicit host in their handle.
  // Also cross-check the original handle against the displayed byline: a
  // canonical actor URL cannot repair conflicting identity claims.
  if (normalizedAccount(raw) !== acct || (host !== 'fedizen.net' && !raw.includes('@'))) return missing;
  try {
    const actor = new URL(article.authorUrl);
    if (actor.protocol !== 'https:' || actor.username || actor.password || actor.port ||
        actor.hostname.toLowerCase() !== host) return missing;
    return {
      sourceAccounts: [{ handle: acct, actorUrl: article.authorUrl }],
      sourceComplete: true,
    };
  } catch {
    return missing;
  }
}

/** Existing Atlas keyword/semantic filter engine operates on this exact
 * FilterablePost contract. No second filtering algorithm or AI engine.
 */
export function spotlightFilterPost(item: SpotlightItem): FilterablePost {
  return {
    id: item.id,
    paragraphs: [item.title, item.description, item.filterText ?? '', item.provider].filter(Boolean),
    linkTitle: item.title,
    linkDescription: item.description,
    authorId: item.sourceAccounts?.[0]?.id,
    visibility: 'public',
  };
}

/** Whether to show an initial loading message instead of an actual result.
 * Trends are deliberately NOT an input: failing/slow optional news cannot
 * hold the entire view in its loading state. Owner moderation is mandatory. */
export function spotlightInitialLoading(input: {
  signedIn: boolean; hasItems: boolean; moderationUnavailable: boolean;
  viewerPending: boolean; articlesPending: boolean;
}): boolean {
  return input.signedIn && !input.hasItems && !input.moderationUnavailable &&
    (input.viewerPending || input.articlesPending);
}

/** Reject blocked/unverifiable source records BEFORE coalescing equal URLs.
 * Public trend metadata alone does not prove a contributor is safe for the
 * viewer. Precedence applies only among records which passed moderation. */
export function selectModeratedSpotlight(
  shared: SpotlightItem[], viewer: SpotlightItem[], moderation: SpotlightModeration,
): SpotlightItem[] {
  const { allowsItem } = compileDiscoveryModeration(moderation);
  const eligible = (items: SpotlightItem[]) => items.filter(allowsItem);
  return combineSpotlight(
    eligible(shared.filter(item => item.reason === 'trending')),
    eligible(viewer),
    eligible(shared.filter(item => item.reason !== 'trending')),
  );
}
