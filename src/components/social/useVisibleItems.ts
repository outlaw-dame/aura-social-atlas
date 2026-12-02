import { useMemo } from 'react';
import type { FilterablePost, FilterPlace } from '@/lib/content-filter';
import { normalizedAccount } from '@/lib/spotlight-curation';
import { useFilteredOut } from './useIntelligence';
import { useFedizenBlocks } from './useFedizenLibrary';
import { useMutes } from './useOwnPosts';

const NONE: { handle: string }[] = [];

export type ItemSubject = FilterablePost & { handle?: string };

/** The accounts a list of handles names, as Spotlight compares them ("@ann" is ann@fedizen.net). */
export function hiddenAccounts(handles: readonly string[]): Set<string> {
  return new Set(handles.map(h => normalizedAccount(h)).filter((h): h is string => !!h));
}

/** Whether an item survives: no hiding or warning filter matched it, and its author isn't someone you block or mute. */
export function keepItem(subject: ItemSubject, filteredOut: ReadonlySet<string>, people: ReadonlySet<string>): boolean {
  if (filteredOut.has(subject.id)) return false;
  const who = subject.handle ? normalizedAccount(subject.handle) : null;
  return !(who && people.has(who));
}

/**
 * Things Atlas shows that aren't Fedizen timeline posts — Voices to know, Fedizen's articles, relay discovery — read
 * the way posts are: left out when a keyword filter that hides or warns matches their words, when their author's
 * server is one you block, or when you block or mute their author on Fedizen. (Fedizen leaves blocked and muted people
 * out of its own timelines; these lists come from elsewhere, so Atlas does it.) `subjectOf` must be stable (a
 * module-level function), and its ids unique across the list.
 */
export function useVisibleItems<T>(items: readonly T[], subjectOf: (item: T) => ItemSubject, place: FilterPlace = 'public'): T[] {
  const blocks = useFedizenBlocks();
  const mutes = useMutes();
  const muted = mutes.people.length ? mutes.people : NONE;
  const people = useMemo(
    () => hiddenAccounts([...(blocks.data?.people ?? []), ...muted].map(p => p.handle)),
    [blocks.data, muted],
  );
  const subjects = useMemo(() => items.map(subjectOf), [items, subjectOf]);
  const out = useFilteredOut(subjects, place);
  return useMemo(() => {
    if (!out.size && !people.size) return [...items];
    return items.filter((_, i) => keepItem(subjects[i]!, out, people));
  }, [items, subjects, out, people]);
}
