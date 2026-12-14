import {checkedArticlePage,nextArticleCursor,articleCursorRepeated} from '@/lib/article-pagination';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';
import { useServerFn } from '@tanstack/react-start';
import { getFedizenArticleActionTarget } from '@/lib/fedizen.functions';
import { useAtlasAuth } from './AuthState';
import { PostActionBar } from './PostActionBar';
import { useReactions } from './usePostActions';
import { useSaveToggle, LIBRARY_PROBLEM } from './useFedizenLibrary';
import { ReplyComposer } from './ReplyComposer';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { ArrowUpRight, BookOpen, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { getRecentArticles } from '@/lib/bonfire.functions';
import { openFediProfile } from '@/lib/fedi-profile';
import { AuthorCards } from './ArticleAuthors';
import type { BonfireArticle } from '@/lib/spotlight';
import { useVisibleItems } from './useVisibleItems';
import { articleDiscoverySubject } from '@/lib/discovery-subjects';

/** An article as your filters read it: title, summary and text, by its author. */
const articleSubject = articleDiscoverySubject;

const NO_ARTICLES: BonfireArticle[] = [];
const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return 'the web'; } };
const when = (d?: string) => d ? new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';

/**
 * Fedizen's articles: a short preview (Discover), or the Articles feed itself (`full`), every page loaded so far
 * with a button for the next 20 (Fedizen's articles feed, paged by its cursor).
 */
export function useArticles(full: boolean,active=true) {
  const preview = useQuery({ queryKey: ['bonfire-articles'], queryFn: async () => checkedArticlePage(await getRecentArticles()), staleTime: 5 * 60_000, enabled: active&&!full,retry:false });
  const feed = useInfiniteQuery({
    queryKey: ['bonfire-articles', 'feed'],
    queryFn: async ({ pageParam }) => checkedArticlePage(await getRecentArticles({ data: pageParam ? { after: pageParam } : {} })),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last,_pages,_lastParam,pageParams) => nextArticleCursor(last,pageParams),
    staleTime: 5 * 60_000, enabled: active&&full,retry:false,
  });
  const pages = useMemo(() => feed.data?.pages ?? [], [feed.data]);
  const loaded = useMemo(() => {
    const seen = new Set<string>();
    return full ? pages.flatMap(p => p.articles).filter(a => (seen.has(a.id) ? false : (seen.add(a.id), true))) : preview.data?.articles ?? NO_ARTICLES;
  }, [full, pages, preview.data]);
  // Your filters, blocked servers, and the people you block or mute on Fedizen apply to articles as to posts.
  const visible = useVisibleItems(loaded, articleSubject,'public','rollout',active);
  const all = visible.shown;
  const cursorRepeated=full&&articleCursorRepeated(pages.at(-1),feed.data?.pageParams??[]);
  const moreFailed=full&&feed.isFetchNextPageError&&pages.length>0;
  const more=active&&full&&feed.hasNextPage?()=>{if(!feed.isFetching)void feed.fetchNextPage({cancelRefetch:false});}:undefined;
  return {
    articles: all,
    hidden: visible.hidden,
    /** Your block and mute lists: articles wait for them ('checking') and pause without them ('unavailable'). */
    moderation: visible.status, retryModeration: visible.retry,
    isLoading: active&&(full ? feed.isPending : preview.isPending),
    offline:active&&(full?feed.fetchStatus==='paused'&&feed.isPending:preview.fetchStatus==='paused'&&preview.isPending),
    failed: full ? feed.isError&&!moreFailed : preview.isError,
    retry: () => (full ? feed.refetch({cancelRefetch:false}) : preview.refetch({cancelRefetch:false})),
    more,loadingMore: feed.isFetchingNextPage,
    moreFailed,cursorRepeated,
    end: full && pages.length > 0 && !feed.hasNextPage && !cursorRepeated,
  };
}


/** Mounted only for an opened, still-visible article. One owner-keyed lookup,
 * not a status hydration request for every card in the article grid. */
type ArticleActionsProps = { article: BonfireArticle; onClose: () => void; renderMobileReply?: (post: FedizenPost, close: () => void) => ReactNode };
export function ArticleActions(props: ArticleActionsProps) {
  const { user } = useAtlasAuth();
  return <OwnerArticleActions key={user?.id ?? 'signed-out'} {...props} />;
}

function OwnerArticleActions({ article, onClose, renderMobileReply }: ArticleActionsProps) {
  const { user } = useAtlasAuth();
  const read = useServerFn(getFedizenArticleActionTarget);
  const reactions = useReactions(), save = useSaveToggle();
  const [reply, setReply] = useState<FedizenPost | null>(null);
  const [mobileReply, setMobileReply] = useState<FedizenPost | null>(null);
  const uid = user?.id;
  const target = useQuery({
    queryKey: ['article-action-target', uid, article.id, article.url],
    queryFn: () => {
      if (!uid) throw new Error('No active Atlas session');
      return read({ data: { expectedAtlasUserId: uid, articleId: article.id, articleUrl: article.url } });
    },
    enabled: !!uid, staleTime: 0, gcTime: 0, retry: false,
    refetchOnWindowFocus: false,
  });
  const post = target.isSuccess && !target.isFetching ? target.data?.post : null;
  // The public article is not permission to act on an unverified status.
  // Keep all interactions disabled on resolution failure or account switch.
  return <div className="min-w-0 flex-1">
    {post ? <PostActionBar post={post} reactions={{ ...reactions, quote: async p => { await reactions.quote(p); onClose(); } }} save={save} onReply={renderMobileReply ? setMobileReply : setReply} />
      : <div className="text-xs text-muted-foreground">
        <span>{!uid ? 'Sign in to interact.' : target.isFetching ? 'Checking article actions…' : target.data?.error === 'not-found' ? 'Fedizen could not identify this article for interactions.' : target.data?.error ? LIBRARY_PROBLEM[target.data.error] : 'Article actions are temporarily unavailable.'}</span>
        {!!uid && !target.isFetching && <Button size="sm" variant="link" onClick={() => void target.refetch()}>Retry</Button>}
      </div>}
    {(reactions.error || save.error) && <p role="alert" className="text-xs text-muted-foreground">{reactions.error || save.error}</p>}
    {mobileReply && post && renderMobileReply?.(mobileReply, () => setMobileReply(null))}
    {reply && post && <ReplyComposer aboveArticle post={reply} onClose={() => setReply(null)} />}
  </div>;
}

export function RecentArticles({ full = false }: { full?: boolean }) {
  const a$ = useArticles(full);
  const [open, setOpen] = useState<BonfireArticle | null>(null);
  const articles = full ? a$.articles : a$.articles.slice(0, 9);
  const active = open && a$.moderation === 'ready' ? a$.articles.find(a => a.id === open.id && a.url === open.url) : undefined;
  return <section aria-labelledby="recent-articles-heading" className="mb-12">
    <div className="mb-5 flex items-baseline justify-between"><h2 id="recent-articles-heading" className="flex items-center gap-2 font-serif text-2xl italic"><BookOpen className="size-5 text-accent" />{full ? 'Articles' : 'Recent articles'}</h2><span className="text-[10px] uppercase text-muted-foreground">Live from Fedizen</span></div>
    {a$.offline ? <p role="status" className="text-sm text-muted-foreground">Waiting for a network connection.</p>
      : a$.isLoading ? <p role="status" className="text-sm text-muted-foreground">Loading articles from Fedizen…</p>
      : a$.moderation === 'checking' ? <p className="text-sm text-muted-foreground">Checking who you block and mute…</p>
      : a$.moderation === 'unavailable' ? <p className="text-sm text-muted-foreground">Atlas couldn’t verify your complete moderation policy, so articles are paused. <Button variant="link" size="sm" className="px-1" onClick={() => a$.retryModeration()}>Try again</Button></p>
      : a$.failed ? <p className="text-sm text-muted-foreground">Fedizen couldn’t be reached right now. <Button variant="link" size="sm" className="px-1" onClick={() => a$.retry()}>Try again</Button></p>
      : !articles.length ? <p className="text-sm text-muted-foreground">{a$.hidden ? 'Your filters hide every article Fedizen sent.' : 'Fedizen answered, but no articles have been published yet.'}</p>
      : <div className="grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-7 sm:grid-cols-2 lg:grid-cols-3">{articles.map(a => <article key={a.id}>
        <button type="button" onClick={() => setOpen(a)} className="group block w-full text-left">
          {a.image && <div className="mb-3 overflow-hidden rounded-2xl"><img src={a.image} alt="" loading="lazy" className="aspect-[16/9] w-full object-cover transition-transform duration-700 group-hover:scale-[1.025]" /></div>}
          <h3 className="font-serif text-xl leading-snug group-hover:underline">{a.title}</h3>
          {a.summary && <p className="mt-2 line-clamp-2 text-sm text-muted-foreground">{a.summary}</p>}
          <p className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">{a.avatar && <img src={a.avatar} alt="" referrerPolicy="no-referrer" loading="lazy" onError={e => { e.currentTarget.style.display = 'none'; }} className="size-5 atlas-avatar object-cover" />}<span className="truncate">{a.author}</span><span>· {when(a.date)}</span></p>
        </button>
      </article>)}</div>}
    {full && !a$.isLoading && !a$.failed && a$.moderation === 'ready' && (articles.length > 0 || a$.hidden > 0 || a$.more || a$.cursorRepeated) && <div className="mt-8 flex justify-center" aria-live="polite">
      {a$.moreFailed ? <p className="text-sm text-muted-foreground">Fedizen couldn’t send more articles right now. <Button variant="link" size="sm" className="px-1" disabled={a$.loadingMore} onClick={() => a$.more?.()}>Try again</Button></p>
        : a$.more ? <Button variant="outline" className="rounded-full" disabled={a$.loadingMore} onClick={() => a$.more?.()}>{a$.loadingMore ? 'Loading…' : 'More articles'}</Button>
        : a$.cursorRepeated ? <p className="text-sm text-muted-foreground">Fedizen repeated a page. More articles could not be verified. <Button variant="link" size="sm" onClick={() => a$.retry()}>Refresh</Button></p>
        : a$.end ? <p className="text-sm text-muted-foreground">That’s every article Fedizen knows of.</p> : null}
    </div>}
    {active && <div className="social-backdrop fixed inset-0 z-[60] grid place-items-center px-4 py-6" onClick={() => setOpen(null)}>
      <section role="dialog" aria-modal="true" aria-labelledby="article-title" className="flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-border bg-card text-card-foreground shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-border px-5 py-3"><p className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">{active.avatar && <img src={active.avatar} alt="" referrerPolicy="no-referrer" onError={e => { e.currentTarget.style.display = 'none'; }} className="size-6 atlas-avatar object-cover" />}<span className="truncate">{active.authorUrl ? <button type="button" onClick={() => openFediProfile({ actor: active.authorUrl, acct: active.handle, name: active.author })} className="font-semibold text-foreground hover:underline" aria-label={`More from ${active.author}`}>{active.author}</button> : <span className="font-semibold text-foreground">{active.author}</span>}{active.handle ? ` ${active.handle}` : ''} · {when(active.date)}</span></p><Button variant="ghost" size="icon" aria-label="Close article" onClick={() => setOpen(null)}><X /></Button></div>
        <div className="overflow-y-auto px-6 py-6">
          {active.image && <img src={active.image} alt="" className="mb-5 w-full rounded-2xl object-cover" />}
          <h2 id="article-title" className="font-serif text-3xl leading-tight">{active.title}</h2>
          {/* Its authors as Atlas verified them on the page it was published at (article-origins.server.ts). */}
          <AuthorCards authors={active.authors} />
          <div className="mt-5 space-y-4 text-[15px] leading-relaxed">{active.paragraphs.map((p, i) => <p key={i}>{p}</p>)}</div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3 text-xs text-muted-foreground"><ArticleActions key={`${active.id}:${active.url}`} article={active} onClose={() => setOpen(null)} /><Button asChild size="sm" variant="outline"><a href={active.origin ?? active.url} target="_blank" rel="noopener noreferrer">{active.origin ? `Open on ${hostOf(active.origin)}` : 'Open on Fedizen'}<ArrowUpRight /></a></Button></div>
      </section>
    </div>}
  </section>;
}
