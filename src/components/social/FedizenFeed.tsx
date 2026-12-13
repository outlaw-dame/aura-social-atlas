import { Link } from '@tanstack/react-router';
import { ArrowUpRight, Link2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from '@/components/ui/alert-dialog';
import { useFedizen } from './useFedizen';
import {useFeedLatencyProbe} from './useFeedLatencyProbe';
import { PublicFedizenFeed } from './PublicFedizenFeed';
import { selectBonfireHome } from '@/lib/bonfire-native-presentation';
import { CollectionLinks } from './CollectionsDesktop';
import { SaveButton } from './SavedAndCircles';
import { PostArticleCard } from './ArticleAuthors';
import { VideoPlayer } from './VideoPlayer';
import { FeedPostCard, useFeedPostActions } from './FeedPostCard';
import { useMemo, useRef, type CSSProperties } from 'react';
import { NewPostFaces } from './NewPostFaces';
import { newPostsLabel } from '@/lib/new-post-faces';
import { ArrowUp, Loader2 } from 'lucide-react';
import { useHomeTimeline } from './useHomeTimeline';
import { useKeepHome } from './useKeepHome';
import { useReadingPosition } from './useReadingPosition';
import { savedNote } from '@/lib/home-timeline';
import { useLoadMoreSentinel } from './useOlderPages';
import { OlderFooter } from './OlderFooter';
import { useNativeNewPosts } from './useNativeNewPosts';

const when = (d?: string) => d ? new Date(d).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';

/** Desktop: your real Fedizen home timeline and notifications, once you connect your Fedizen account. */
export function FedizenFeed() {
  const f = useFedizen();
  const actions = useFeedPostActions();
  const list = useRef<HTMLDivElement>(null);
  const latencyRoot=useFeedLatencyProbe({surface:'home-desktop',scope:f.userId,active:f.signedIn,ready:!!f.data?.connected&&!f.data.error&&!f.data.restored&&!f.data.savedAt,root:list});
  const restSource = !!f.data?.connected && !f.data.error && selectBonfireHome(f.data, f.native).source !== 'native';
  const tl = useHomeTimeline(f.data, restSource, list, f.updatedAt, { restored: f.restored, drop: f.dropRestored });
  // Opens where the reader left Home, on this device or another (Fedizen's marker); keeps where they are.
  useReadingPosition(f.userId, 'home', tl.posts, list, restSource, { has: tl.hasOlder, loading: tl.loadingOlder, load: tl.loadOlder });
  const nativeSource = !!f.data?.connected && !f.data.error && selectBonfireHome(f.data, f.native).source === 'native';
  useReadingPosition(f.userId, 'home-native', f.native?.posts ?? [], list, nativeSource, {
    has: !!f.hasMoreNative,
    loading: !!f.loadingMoreNative,
    load: f.loadMoreNative,
  });
  const nativeEnd = useLoadMoreSentinel(nativeSource && !!f.hasMoreNative && !f.moreNativeError, f.loadMoreNative);
  // Native posts newer than a kept copy wait with the rest, so they aren't counted twice.
  const nativeShown = useMemo(() => (nativeSource ? [...f.restoredHeld, ...(f.native?.posts ?? [])] : []), [nativeSource, f.restoredHeld, f.native?.posts]);
  const nativeNew = useNativeNewPosts(nativeSource, nativeShown, f.refreshNative, list);
  // Home as shown is kept on this device, so a refresh opens on it (lib/home-snapshot).
  const shownHome = f.data && selectBonfireHome(f.data, f.native);
  const nativeKeepable = useMemo(() => {
    const skip = new Set(f.restoredUnchecked);
    return (shownHome?.posts ?? []).filter(p => !skip.has(p.id));
  }, [shownHome?.posts, f.restoredUnchecked]);
  useKeepHome(f.userId, f.data, shownHome?.source ?? 'rest', restSource ? tl.keepable : nativeKeepable, !!shownHome,
    shownHome?.source === 'native' ? (shownHome.profile as Record<string, unknown> | null) : undefined);
  // One pill for either source: what's new above the feed, and how to show it.
  const fresh = restSource ? { count: tl.newCount, gap: tl.gap, faces: tl.faces, reveal: tl.reveal } : nativeSource
    ? { count: nativeNew.newCount + f.restoredHeld.length, gap: nativeNew.gap || f.restoredGap, faces: nativeNew.faces,
      reveal: () => { f.dropRestored(); void nativeNew.reveal(); } } : null;
  // No heading: the Following tab already names this feed (AGENTS.md: don't restate what the navigation says).
  const head = null;
  if (!f.signedIn) return <><section className="mb-12">{head}<p className="text-sm text-muted-foreground">Sign in to Atlas to see your Fedizen feed. <Link to="/auth" className="text-accent underline">Sign in</Link></p></section><PublicFedizenFeed /></>;
  if (f.loading) return <section className="mb-12">{head}<p className="text-sm text-muted-foreground">Loading your Fedizen feed…</p></section>;
  if (f.queryError) return <section className="mb-12">{head}<p className="text-sm text-muted-foreground">Atlas couldn’t check your Fedizen connection. <Button variant="link" size="sm" className="px-1" onClick={f.retry}>Try again</Button></p></section>;
  if (!f.data?.connected || f.data.error === 'expired') return <><section className="mb-12 rounded-2xl border border-border p-6">{head}
    <p className="text-sm text-muted-foreground">{f.data?.error === 'expired' ? 'Fedizen ended Atlas’s access. Connect again to keep reading.' : 'Connect your Fedizen account to see your timeline and notifications here, and to join groups and follow people from Atlas.'}</p>
    {f.embedded ? <Button asChild className="mt-4"><a href={`${window.location.origin}/feeds`} target="_blank" rel="noopener noreferrer">Open Atlas in a new tab to connect<ArrowUpRight /></a></Button>
      : <Button className="mt-4" onClick={() => void f.connect()} disabled={f.actionBusy}><Link2 />{f.actionBusy ? 'Connecting…' : 'Connect Fedizen'}</Button>}
    {f.error && <p role="alert" className="mt-3 text-sm text-destructive">{f.error}</p>}
  </section><PublicFedizenFeed /></>;
  const { error } = f.data;
  const displayed = selectBonfireHome(f.data, f.native);
  const { posts } = displayed;
  return <section className="mb-12">{head}
    {f.error && <p role="alert" className="mb-4 text-sm text-destructive">{f.error}</p>}
    {actions.error && <p role="alert" className="mb-4 text-sm text-destructive">{actions.error}</p>}
    {f.data.savedAt && displayed.source !== 'native' && <p role="status" className="mb-4 text-sm text-muted-foreground">{savedNote(f.data.savedAt)} <Button variant="link" size="sm" className="px-1" onClick={f.retry}>Try again</Button></p>}
    {error && displayed.source !== 'native' && <p className="mb-4 text-sm text-muted-foreground">Fedizen couldn’t send your timeline right now. <Button variant="link" size="sm" className="px-1" onClick={f.retry}>Try again</Button></p>}
    <div ref={latencyRoot} className="space-y-6">
      {/* New posts wait here until asked for (Bonfire: "Show N new activities"; Mastodon: "N new items"). */}
      {fresh && fresh.count > 0 && <div className="pointer-events-none sticky top-20 z-30 -mb-2 flex justify-center">
        <button type="button" onClick={fresh.reveal} aria-label={newPostsLabel(fresh.count, fresh.gap, fresh.faces)} disabled={nativeNew.revealing} style={{ '--atlas-pill-bg': 'var(--primary)' } as CSSProperties} className="pointer-events-auto flex h-10 items-center gap-2 rounded-full bg-primary pl-3.5 pr-1.5 text-sm font-medium text-primary-foreground shadow-lg transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {nativeNew.revealing ? <Loader2 className="size-4 animate-spin" /> : <ArrowUp className="size-4" />}{fresh.faces.length ? <NewPostFaces faces={fresh.faces} /> : <span className="pr-2">{fresh.count === 1 ? '1 new post' : `${fresh.count}${fresh.gap ? '+' : ''} new posts`}</span>}
        </button>
      </div>}
      {(restSource ? tl.posts : posts).length ? (restSource ? tl.posts : posts).map(p => <div key={p.id} data-post-id={p.id}><FeedPostCard post={p} actions={actions} /></div>) : error && displayed.source !== 'native' ? null : <p className="text-sm text-muted-foreground">Your Fedizen timeline is empty. Follow people on Fedizen and their posts will appear here.</p>}
      {restSource && tl.hasOlder && <OlderFooter sentinel={tl.sentinel} loading={tl.loadingOlder} failed={tl.olderFailed} retry={() => void tl.loadOlder()} />}
      {/* Bonfire's own Home: older pages load as the reader nears the end, as the REST Home does. */}
      {displayed.source === 'native' && f.hasMoreNative && <OlderFooter sentinel={nativeEnd} loading={f.loadingMoreNative} failed={f.moreNativeError} retry={f.loadMoreNative} />}</div>
    {/* As the phone, after the feed: Disconnect revokes Atlas's access at Fedizen, so it asks first. Activity has its own page. */}
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="link" size="sm" className="mt-6 px-0 text-xs text-muted-foreground" disabled={f.actionBusy}>{f.actionBusy ? 'Disconnecting…' : 'Disconnect Fedizen'}</Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect Fedizen?</AlertDialogTitle>
          <AlertDialogDescription>Atlas will stop reading and acting for your Fedizen account until you connect again.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={() => void f.disconnect()}>Disconnect</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    {actions.dialog}
  </section>;
}

