import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useQueries, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { getVoiceAvatars, getVoices } from '@/lib/voices.functions';
import { getVoiceActivity } from '@/lib/voice-activity.functions';
import { recentlyActiveVoices, spreadVoiceCategories, voiceDatesFromEvidence, type VoiceActivityEvidence } from '@/lib/voice-recency';
import { getFollowedHandles } from '@/lib/fedizen.functions';
import { useServerFn } from '@tanstack/react-start';
import { useAtlasAuth } from './AuthState';
import { categoryOf, VOICE_CATEGORIES, voicesPage, VOICES_PER_PAGE, voiceExclusionKey, type Voice, type VoiceCategory } from '@/lib/voices';
import { parseHandle } from '@/lib/article-author';
import { openFediProfile } from '@/lib/fedi-profile';
import { VoiceAvatar } from './VoiceAvatar';
import { VoiceCopy, useVoiceTranslationService } from './VoiceCopy';
export { compactCount } from '@/lib/voices-format';
import { readKeptPublic, writeKeptPublic } from '@/lib/kept-public';
import { useVisibleItems } from './useVisibleItems';
import { voiceDiscoverySubject } from '@/lib/discovery-subjects';


const DAY = 24 * 3_600_000;
/** Stable combine lets TanStack Query structurally share unchanged evidence. */
const combineVoiceActivity = (reads: readonly UseQueryResult<Record<string, VoiceActivityEvidence | null>>[]) => ({
  evidence: Object.assign({}, ...reads.filter(read => !read.isError).map(read => read.data ?? {})) as Record<string, VoiceActivityEvidence | null>,
  busy: reads.some(read => read.isFetching || read.isPending),
});

export const VOICE_BLURB: Record<VoiceCategory | 'all', string> = {
  all: 'Public writers, journalists, artists, musicians, streamers and video creators across the fediverse',
  popular: 'Directory-listed public creators, including Mastodon, Misskey, Sharkey, Catodon and FediDB',
  writer: 'Writers and journalists from Ghost, Micro.blog, WriteFreely, Mastodon and other publishers',
  podcast: 'Podcasters from Castopod and the open podcast ecosystem',
  video: 'PeerTube channels, Loops creators, filmmakers and public video publishers',
};

/** Voices whose handle isn't among those the person follows (full, lowercase handles from Fedizen). */
export function notFollowed(voices: Voice[], handles: string[] | undefined, pending: readonly string[] = []): Voice[] {
  if (!handles) return voices; // Only the signed-out public view is unscreened.
  const excluded = new Set([...handles, ...pending].map(h => parseHandle(h)?.toLowerCase()).filter((h): h is string => !!h));
  // An unparseable website/blog path cannot reliably be checked against a
  // Fedizen follow and shouldn't masquerade as a new followable creator.
  return voices.filter(v => {
    const account = parseHandle(v.handle);
    return !!account && !excluded.has(account.toLowerCase());
  });
}

/**
 * Voices to know, shared by desktop (this file) and the phone (f7/Discover.tsx): real open-web voices six at a time,
 * rotating every 20 s, filtered by kind; "All" interleaves the kinds. Each opens its profile in Atlas.
 */
export function useVoicesToKnow() {
  const [page, setPage] = useState(0);
  const [checkedCandidateLimit, setCheckedCandidateLimit] = useState(36);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const forceNextFollowRead = useRef(false);
  const [kind, setKind] = useState<VoiceCategory | 'all'>('all');
  const translation = useVoiceTranslationService();
  // Opens on this device's copy from the last day (kept-public.ts), then asks the server when it's over an hour old.
  const keptAvatars = useMemo(() => (typeof window === 'undefined' ? null : readKeptPublic<Awaited<ReturnType<typeof getVoiceAvatars>>>('voice-avatars', DAY)), []);
  const keptVoices = useMemo(() => (typeof window === 'undefined' ? null : readKeptPublic<Awaited<ReturnType<typeof getVoices>>>('voices-v3', DAY)), []);
  const { data: avatars } = useQuery({ queryKey: ['voice-avatars'], queryFn: async () => { const r = await getVoiceAvatars(); writeKeptPublic('voice-avatars', r); return r; }, staleTime: 3600_000,
    ...(keptAvatars ? { initialData: keptAvatars.data, initialDataUpdatedAt: keptAvatars.savedAt } : {}) });
  const { data } = useQuery({ queryKey: ['voices-v3'], queryFn: async () => { const r = await getVoices(); writeKeptPublic('voices-v3', r); return r; }, staleTime: 3600_000,
    ...(keptVoices ? { initialData: keptVoices.data, initialDataUpdatedAt: keptVoices.savedAt } : {}) });
  // Signed in with Fedizen: leave out who they already follow there.
  const { user } = useAtlasAuth();
  const followedFn = useServerFn(getFollowedHandles);
  const { data: followed, isPending: readingFollows, isError: followsError, refetch: refetchFollows } = useQuery({
    queryKey: ['fedizen-followed-handles', user?.id],
    queryFn: () => {
      // Explicit retry bypasses the server's cached incomplete read exactly
      // ONCE. Normal focus refreshes should reuse the bounded server cache.
      const refresh = forceNextFollowRead.current;
      forceNextFollowRead.current = false;
      return followedFn({ data: { expectedAtlasUserId: user!.id, ...(refresh ? { refresh: true } : {}) } });
    },
    enabled: !!user, staleTime: 90_000, retry: false, refetchOnWindowFocus: true,
  });
  const { data: locallyExcluded } = useQuery<string[]>({
    queryKey: voiceExclusionKey(user?.id),
    queryFn: async () => [], enabled: false, initialData: [],
  });
  const followStatus = !user ? 'public' as const : readingFollows ? 'checking' as const :
    followsError || !followed?.complete || !!followed.error ? 'unavailable' as const : 'verified' as const;
  // The public catalog only nominates candidates. A verified PUBLIC post
  // within a rolling 45-day window is required for every displayed card,
  // including signed-out users and curated fallback entries.
  const candidatePool = useMemo(() => spreadVoiceCategories(data?.voices ?? []), [data?.voices]);
  const batches = useMemo(() => {
    const selected = candidatePool.slice(0, checkedCandidateLimit);
    const result: string[][] = [];
    for (let i = 0; i < selected.length; i += 12) {
      result.push(selected.slice(i, i + 12).map(v => v.handle.replace(/^@/, '').toLowerCase()));
    }
    return result;
  }, [candidatePool, checkedCandidateLimit]);
  const activityFn = useServerFn(getVoiceActivity);
  const canVerify = followStatus === 'public' || followStatus === 'verified';
  const { evidence: activityEvidence, busy: activityBusy } = useQueries({
    queries: batches.map(handles => ({
      queryKey: ['voices-public-activity-45d-v2', ...handles],
      queryFn: () => activityFn({ data: { handles } }),
      enabled: canVerify,
      staleTime: 20 * 60_000,
      refetchOnWindowFocus: true,
      retry: false,
    })),
    combine: combineVoiceActivity,
  });
  const activityDates = useMemo(() => voiceDatesFromEvidence(activityEvidence), [activityEvidence]);
  const activeCandidates = useMemo(() => recentlyActiveVoices(candidatePool, activityDates, clockNow), [candidatePool, activityDates, clockNow]);
  const eligible: Voice[] = useMemo(() => followStatus === 'public' ? activeCandidates
    : followStatus === 'verified'
      ? notFollowed(activeCandidates, followed?.handles ?? [], locallyExcluded)
      : [], [followStatus, activeCandidates, followed?.handles, locallyExcluded]);
  // Your filters, blocked servers, and the people you block or mute on Fedizen apply to suggestions too.
  const voiceSubject = useCallback((v: Voice) => voiceDiscoverySubject(v, activityEvidence[v.handle.replace(/^@/, '').toLowerCase()]), [activityEvidence]);
  const moderation = useVisibleItems(eligible, voiceSubject);
  const all = moderation.shown;

  // Fetch just the next bounded verification tranche when too few genuinely
  // active creators are known. Never scan every remote server per page load.
  const eligibleInCategory = kind === 'all' ? all.length : all.filter(v => categoryOf(v) === kind).length;
  useEffect(() => {
    // Not while the block and mute lists are still read (nothing is shown then): that would read every tranche at once.
    if (!canVerify || activityBusy || moderation.status !== 'ready' || eligibleInCategory >= (kind === 'all' ? 18 : 6)) return;
    const next = Math.min(96, candidatePool.length);
    if (checkedCandidateLimit < next) setCheckedCandidateLimit(n => Math.min(next, n + 24));
  }, [canVerify, activityBusy, moderation.status, eligibleInCategory, checkedCandidateLimit, candidatePool.length, kind]);
  // Date math must change while the app remains open overnight, not merely
  // when the build was released or the directory happened to be cached.
  useEffect(() => {
    const timer = setInterval(() => setClockNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const list = useMemo(() => {
    if (kind !== 'all') return all.filter(v => categoryOf(v) === kind);
    const by = (['popular', 'writer', 'podcast', 'video'] as const).map(k => all.filter(v => categoryOf(v) === k));
    const out: Voice[] = [];
    for (let i = 0; by.some(l => i < l.length); i++) for (const l of by) if (l[i]) out.push(l[i]);
    return out;
  }, [all, kind]);
  const pages = Math.max(1, Math.ceil(list.length / VOICES_PER_PAGE));
  useEffect(() => { const t = setInterval(() => setPage(p => p + 1), 20000); return () => clearInterval(t); }, [page]);
  useEffect(() => { setPage(0); }, [kind]);
  const open = (v: Voice) => {
    const h = parseHandle(v.handle);
    if (h) openFediProfile({ acct: h, name: v.name }); else window.open(v.url, '_blank', 'noopener,noreferrer');
  };
  return {
    kind, setKind, page, pages, next: () => setPage(p => p + 1), open,
    voices: voicesPage(page, list).map(v => ({ ...v, avatar: v.avatar ?? avatars?.[v.id] ?? undefined, inAtlas: !!parseHandle(v.handle) })),
    fedidbDown: !!data && kind === 'popular' && !data.sources.fedidb,
    activityChecking: canVerify && activityBusy,
    /** The block and mute lists: suggestions wait for them ('checking') and pause without them ('unavailable'). */
    moderationStatus: moderation.status, retryModeration: moderation.retry,
    translation,
    followStatus, retryFollows: () => { forceNextFollowRead.current = true; void refetchFollows(); },
  };
}

/** Rotating list of real open-web voices, six at a time; filter by kind. Each opens its profile in Atlas. */
export function VoicesToKnow() {
  const { kind, setKind, page, pages, next: nextPage, open, voices, fedidbDown, activityChecking, followStatus, retryFollows, translation, moderationStatus, retryModeration } = useVoicesToKnow();
  return <div>
    <div role="tablist" aria-label="Kinds of voices" className="mb-3 flex flex-wrap gap-1.5">
      {VOICE_CATEGORIES.map(c => <button key={c.id} type="button" role="tab" aria-selected={kind === c.id} onClick={() => setKind(c.id)}
        className={`rounded-full border px-2.5 py-1 text-[11px] transition-colors ${kind === c.id ? 'border-transparent bg-accent text-accent-foreground' : 'border-border text-muted-foreground hover:text-foreground'}`}>{c.label}</button>)}
    </div>
    <div className="mb-5 flex items-center justify-between gap-2">
      <p className="text-[11px] text-muted-foreground">{VOICE_BLURB[kind]}</p>
      <Button variant="ghost" size="sm" className="h-7 shrink-0 gap-1 rounded-full px-2 text-[11px]" onClick={nextPage} aria-label="Show more voices"><RefreshCw className="size-3" />{(page % pages) + 1}/{pages}</Button>
    </div>
    {followStatus === 'checking' && <p className="text-xs text-muted-foreground">Checking your Fedizen following list before suggesting new creators…</p>}
    {followStatus === 'unavailable' && <p className="text-xs text-muted-foreground">Your complete Fedizen following list is unavailable, so Atlas has paused personalized suggestions rather than recommending accounts you already follow. <button type="button" onClick={retryFollows} className="underline">Retry</button></p>}
    {moderationStatus === 'checking' && <p className="text-xs text-muted-foreground">Checking who you block and mute before suggesting creators…</p>}
    {moderationStatus === 'unavailable' && <p className="text-xs text-muted-foreground">Atlas couldn’t read your complete block and mute lists, so suggestions are paused. <button type="button" onClick={retryModeration} className="underline">Retry</button></p>}
    {activityChecking && !voices.length && followStatus !== 'unavailable' && <p className="text-xs text-muted-foreground">Checking creators’ recent public posts before recommending them…</p>}
    {!activityChecking && !voices.length && moderationStatus === 'ready' && (followStatus === 'public' || followStatus === 'verified') && <p className="text-xs text-muted-foreground">No recently active public creators could be verified from the available directories.</p>}
    <ul className="space-y-5">{voices.map(v => {
      return <li key={v.id} className="border-b border-border pb-5 animate-in fade-in duration-500">
        <button type="button" onClick={() => open(v)} className="group flex w-full items-start gap-3 text-left" aria-label={`${v.name} on ${v.network}`}>
          <VoiceAvatar voice={v} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1 text-xs font-semibold group-hover:underline">{v.name}{!v.inAtlas && <ArrowUpRight className="size-3 text-muted-foreground" />}</span>
            <span className="block truncate text-[10px] text-muted-foreground">{v.handle}</span>

          </span>
        </button>
        <div className="pl-[52px]"><VoiceCopy voice={v} service={translation} /></div>
      </li>;
    })}</ul>
    {fedidbDown && <p className="text-[11px] text-muted-foreground">FediDB couldn’t be reached; try again later.</p>}
  </div>;
}
