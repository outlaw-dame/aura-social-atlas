import {createReadRecovery,moderationReadDegraded} from '@/lib/fedizen-read-recovery';
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import type { VerifiedDiscoverySubject } from '@/lib/discovery-subjects';
export type { VerifiedDiscoverySubject } from '@/lib/discovery-subjects';
import type { FilterablePost, FilterPlace } from '@/lib/content-filter';
import { compileDiscoveryModeration, normalizedAccount, type SpotlightModeration } from '@/lib/spotlight-curation';
import { getHiddenAccounts, type HiddenAccounts } from '@/lib/spotlight.functions';
import { useAtlasAuth } from './AuthState';
import { useFilteredOut, useStrictSpotlightFilters } from './useIntelligence';
import { hiddenAccountsKey } from './originRepliesCache';

export type ItemSubject = FilterablePost & { handle?: string };

/** Where the reader's block and mute lists stand. `checking` and `unavailable` show nothing: never a list read without them. */
export type HiddenStatus = 'ready' | 'checking' | 'unavailable';

/** Whether an item survives: no hiding or warning filter (or blocked server) matched it, and its author isn't someone you block or mute. */
export function keepItem(subject: ItemSubject, filteredOut: ReadonlySet<string>, people: ReadonlySet<string>): boolean {
  if (filteredOut.has(subject.id)) return false;
  const who = subject.handle ? normalizedAccount(subject.handle) : null;
  return !(who && people.has(who));
}

/** What the server's answer means for a list: whose posts to leave out, or that the list must wait. */
export function hiddenFrom(signedIn: boolean, answer: HiddenAccounts | undefined, failed: boolean): { status: HiddenStatus; people: ReadonlySet<string> } {
  if (!signedIn) return { status: 'ready', people: NO_ONE };
  if (failed) return { status: 'unavailable', people: NO_ONE };
  if (!answer) return { status: 'checking', people: NO_ONE };
  if (answer.state === 'not-connected') return { status: 'ready', people: NO_ONE };
  if (answer.state === 'unavailable') return { status: 'unavailable', people: NO_ONE };
  return { status: 'ready', people: new Set(answer.accounts) };
}
const NO_ONE: ReadonlySet<string> = new Set();

/**
 * Everyone you block or mute on Fedizen — the complete lists, every page, read exactly as Spotlight reads them and
 * shared with it (getHiddenAccounts). Signed out, or without Fedizen connected, there is no one.
 */
const moderationRecovery=createReadRecovery([30_000,60_000,120_000,180_000],180_000,true);
export function useHiddenAccounts(enabled=true) {
  const { user } = useAtlasAuth();
  const id = user?.id;
  const read = useServerFn(getHiddenAccounts);
  const q = useQuery({
    queryKey: hiddenAccountsKey(id),
    queryFn: () => { if (!id) throw new Error('Atlas user is not signed in.'); return read({ data: { expectedAtlasUserId: id } }); },
    enabled: enabled&&!!id,
    // The server keeps them 3 minutes; a change made on Fedizen itself shows within that, as in Spotlight.
    staleTime: q=>moderationReadDegraded(q.state)?0:60_000,
    refetchInterval:q=>moderationRecovery(q,moderationReadDegraded(q.state)),refetchIntervalInBackground:false,refetchOnWindowFocus:'always',refetchOnReconnect:true,retry:false,
  });
  const { status, people } = useMemo(() => hiddenFrom(!!id, q.data, q.isError), [id, q.data, q.isError]);
  return { status, people, signedIn: !!id, policy: status === 'ready' && id && q.data?.state === 'ready' ? q.data.policy : undefined, retry: () => void q.refetch({cancelRefetch:false}) };
}

/**
 * Things Atlas shows that aren't Fedizen timeline posts — Voices to know, Fedizen's articles, relay discovery — read
 * the way posts are: left out when a keyword filter that hides or warns matches their words, when their author's
 * server is one you block, or when you block or mute their author on Fedizen. (Fedizen leaves blocked and muted people
 * out of its own timelines; these lists come from elsewhere, so Atlas does it.) Until the block and mute lists are
 * known, nothing is shown (`status`). `subjectOf` must be stable (a module-level function), its ids unique.
 */
/** The rollout is explicit, not an automatic fallback when policy reads fail.
 * Independent relay discovery is always strict. Signed-out readers keep
 * their existing public article/creator browsing experience. */
export function strictDiscoveryEnabled(mode: 'strict' | 'rollout', signedIn: boolean, flag: unknown): boolean {
  return mode === 'strict' || (signedIn && flag === 'enabled');
}

const NO_SUBJECTS: VerifiedDiscoverySubject[] = [];

/** A content-filter decision keyed by ID cannot distinguish ambiguous records. */
export function uniqueVerifiedSubjects(subjects: VerifiedDiscoverySubject[], allows: (s: VerifiedDiscoverySubject) => boolean): VerifiedDiscoverySubject[] {
  const counts = new Map<string, number>();
  for (const subject of subjects) counts.set(subject.id, (counts.get(subject.id) ?? 0) + 1);
  return subjects.filter(subject => counts.get(subject.id) === 1 && allows(subject));
}

export function useVisibleItems<T>(items: readonly T[], subjectOf: (item: T) => VerifiedDiscoverySubject, place: FilterPlace = 'public', mode: 'strict' | 'rollout' = 'rollout',enabled=true) {
  const hidden = useHiddenAccounts(enabled);
  const strict = strictDiscoveryEnabled(mode, hidden.signedIn, import.meta.env.VITE_ATLAS_STRICT_DISCOVERY_MODERATION);
  const subjects = useMemo(() => enabled?items.map(subjectOf):NO_SUBJECTS, [items, subjectOf,enabled]);
  const out = useFilteredOut(strict ? NO_SUBJECTS : subjects, place);
  const allows = useMemo(() => compileVerifiedDiscoveryPolicy(hidden.policy), [hidden.policy]);
  const strictSubjects = useMemo(() => strict && hidden.status === 'ready' ? uniqueVerifiedSubjects(subjects, allows) : NO_SUBJECTS, [strict, hidden.status, subjects, allows]);
  const eligibleIds = useMemo(() => new Set(strictSubjects.map(subject => subject.id)), [strictSubjects]);
  const screened = useStrictSpotlightFilters(strictSubjects, enabled&&strict);
  const coverageLimited = strict && hidden.policy?.domainCoverage !== 'complete';
  const status: HiddenStatus = hidden.status !== 'ready' ? hidden.status :
    strict && (coverageLimited || screened.unavailable) ? 'unavailable' :
    strict && screened.checking ? 'checking' : 'ready';
  const shown = useMemo(() => {
    if(!enabled)return [] as T[];
    if (strict) {
      if (hidden.status !== 'ready' || coverageLimited || !screened.policyReady) return [] as T[];
      // A pending/failed candidate must not hold up independently cleared cards.
      return items.filter((_, i) => eligibleIds.has(subjects[i]!.id) && screened.cleared.has(subjects[i]!.id));
    }
    if (status !== 'ready') return [] as T[];
    if (!out.size && !hidden.people.size) return [...items];
    return items.filter((_, i) => keepItem(subjects[i]!, out, hidden.people));
  }, [items, subjects, out, status, hidden.people, strict, eligibleIds, screened.cleared, hidden.status, coverageLimited, screened.policyReady,enabled]);
  return {
    shown, hidden: status === 'ready' ? items.length - shown.length : 0,
    // Existing readers render only at ready. A nonempty independently cleared
    // subset is usable, but pending/failed checks are not counted as blocks.
    status: shown.length && strict ? 'ready' as const : status,
    screeningPending: strict && screened.checking,
    screeningUnavailable: strict && screened.unavailable,
    retry: hidden.retry, coverageLimited,
  };
}

export function verifiedDiscoverySubjectAllowed(subject: VerifiedDiscoverySubject, policy: SpotlightModeration | undefined): boolean {
  // Independent sources have not passed Fedizen's native keyword rules, even
  // when their actor is local. Require complete coverage for every relay item.
  return compileVerifiedDiscoveryPolicy(policy)(subject);
}
/** Compile only for a complete policy. No candidate can turn an incomplete
 * owner snapshot into a successful decision. */
export function compileVerifiedDiscoveryPolicy(policy: SpotlightModeration | undefined): (subject: VerifiedDiscoverySubject) => boolean {
  if (policy?.domainCoverage !== 'complete') return () => false;
  const { allowsSources } = compileDiscoveryModeration(policy);
  return subject => allowsSources(subject.sources, subject.sourceComplete);
}
export function useVerifiedDiscoveryItems<T>(items: readonly T[], subjectOf: (item: T) => VerifiedDiscoverySubject) {
  return useVisibleItems(items, subjectOf, 'public', 'strict');
}
