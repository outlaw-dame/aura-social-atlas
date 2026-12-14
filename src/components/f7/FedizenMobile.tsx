import {useFeedLatencyProbe} from '@/components/social/useFeedLatencyProbe';
import { useFollowRequests } from '@/components/social/useOwnPosts';
import { NewPostFaces } from '@/components/social/NewPostFaces';
import { newPostsLabel } from '@/lib/new-post-faces';
import { useNotificationGroups } from '@/components/social/useNotificationGroups';
import { foldCredits, type FedizenNotice, type FedizenPost } from '@/lib/fedizen-feed';
import { singleNoticeTarget, type NoticeTarget } from '@/lib/notice-target';
import { MobileGroupedActivity } from './MobileActivityList';
import { pushPage } from './navigation';
import { noticeIcon } from './notice-icons';
import { openPost } from '@/lib/open-post';
import { Segmented } from 'framework7-react';
import { openTag } from '@/lib/hashtags';
import { useQuery } from '@tanstack/react-query';
import { ArticleActions, useArticles } from '@/components/social/RecentArticles';
import { useRef, useState } from 'react';
import { Block, BlockFooter, BlockTitle, Button, Card, CardContent, CardFooter, Link, List, ListItem, Navbar, NavRight, Page, Popup, f7 } from 'framework7-react';
import { useLiveAvatar } from '@/components/social/useLiveAvatar';
import { getFedizenPublic } from '@/lib/bonfire.functions';
import type { BonfireArticle } from '@/lib/spotlight';
import { useFedizen, useFedizenMessages } from '@/components/social/useFedizen';
import { openCollection } from '@/lib/collections';
import { openFediProfile } from '@/lib/fedi-profile';
import { SaveLink } from './SavedAndCircles';
import { ArticleCard, AuthorRows } from './ArticleAuthors';
import { ComposeSheet } from './ComposeSheet';

const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return 'the web'; } };
import { Icon } from './F7Extras';
import { MobilePostCard, useMobilePostActions } from './MobilePostCard';
import { FilterPlaceProvider } from '@/components/social/useIntelligence';
import { MobileFilterGate } from './FilterGate';
import { SensitiveMedia } from '@/components/social/SensitiveMedia';
import { AuthorWarning } from '@/components/social/ContentWarning';
import { useKeepHome } from '../social/useKeepHome';
import { useHomeTimeline } from '@/components/social/useHomeTimeline';
import { useReadingPosition } from '@/components/social/useReadingPosition';
import { savedNote } from '@/lib/home-timeline';
import { MobileOlderFooter } from './MobileOlderFooter';
import { PostBody } from '@/components/social/PostBody';
import { PostMediaView, hasPostMedia } from '@/components/social/PostMedia';

const when = (d?: string) => d ? new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';

/** Follow the same native popup lifecycle as phone post replies. The parent
 * unmounts this sheet if the article or authorized target disappears. */
function MobileArticleReply({ post, onClosed }: { post: FedizenPost; onClosed: () => void }) {
  const [opened, setOpened] = useState(true);
  return <ComposeSheet opened={opened} replyTo={post} onClose={() => setOpened(false)} onClosed={onClosed} />;
}

export function MobileRecentArticles({ full = false,visible=true }: { full?: boolean;visible?:boolean }) {
  const a$ = useArticles(full,visible);
  const [open, setOpen] = useState<BonfireArticle | null>(null);
  const active = open && a$.moderation === 'ready' ? a$.articles.find(a => a.id === open.id && a.url === open.url) : undefined;
  const list = full ? a$.articles : a$.articles.slice(0, 6);
  return <>
    <BlockTitle><span className="atlas-blocktitle-icon"><Icon ios="f7:book" md="material:menu_book" /> {full ? 'Articles' : 'Recent articles'}</span></BlockTitle>
    {a$.offline ? <Block strong inset>Waiting for a network connection.</Block>
      : a$.isLoading ? <Block strong inset>Loading articles from Fedizen…</Block>
      : a$.failed ? <Block strong inset>Fedizen couldn’t be reached right now. <Link onClick={() => a$.retry()}>Try again</Link></Block>
      : a$.moderation === 'checking' ? <Block strong inset>Checking who you block and mute…</Block>
      : a$.moderation === 'unavailable' ? <Block strong inset>Atlas couldn’t verify your complete moderation policy, so articles are paused. <Link onClick={() => a$.retryModeration()}>Try again</Link></Block>
      : !list.length ? <Block strong inset>{a$.hidden ? 'Your filters hide every article Fedizen sent.' : 'No articles on Fedizen yet.'}</Block>
      : list.map(a => <div key={a.id} role="button" tabIndex={0} onClick={() => setOpen(a)} onKeyDown={e => {if(e.key==='Enter'||e.key===' '){e.preventDefault();setOpen(a);}}} style={{ cursor: 'pointer' }}><Card outline>
        {a.image && <img src={a.image} alt="" loading="lazy" style={{ width: '100%', aspectRatio: '16/9', objectFit: 'cover', display: 'block' }} />}
        <CardContent><div style={{ fontFamily: 'Instrument Serif, serif', fontSize: 22, lineHeight: 1.2 }}>{a.title}</div>{a.summary && <p style={{ opacity: .7, fontSize: 14, marginBottom: 0 }}>{a.summary.slice(0, 140)}</p>}</CardContent>
        <CardFooter><span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>{a.avatar && <img src={a.avatar} alt="" width={20} height={20} referrerPolicy="no-referrer" loading="lazy" onError={e => { e.currentTarget.style.display = 'none'; }} className="atlas-avatar" style={{ objectFit: 'cover' }} />}{a.author} · {when(a.date)}</span></CardFooter>
      </Card></div>)}
    {full && !a$.isLoading && !a$.failed && a$.moderation === 'ready' && (list.length > 0 || a$.hidden > 0 || a$.more || a$.cursorRepeated) && <Block style={{ textAlign: 'center' }}>
      {a$.moreFailed ? <span>Fedizen couldn’t send more articles right now. <Button small disabled={a$.loadingMore} onClick={() => a$.more?.()}>Try again</Button></span>
        : a$.more ? <Button round outline disabled={a$.loadingMore} onClick={() => a$.more?.()}>{a$.loadingMore ? 'Loading…' : 'More articles'}</Button>
        : a$.cursorRepeated ? <span>Fedizen repeated a page. More articles could not be verified. <Link onClick={() => a$.retry()}>Refresh</Link></span>
        : a$.end ? <span style={{ opacity: .6 }}>That’s every article Fedizen knows of.</span> : null}
    </Block>}
    <Popup opened={!!active} onPopupClosed={() => setOpen(null)} swipeToClose>
      <Page>
        <Navbar title={active?.author ?? ''}><NavRight><Link popupClose iconOnly aria-label="Close article"><Icon ios="f7:xmark" md="material:close" /></Link></NavRight></Navbar>
        {active && <Block>
          {active.image && <img src={active.image} alt="" style={{ width: '100%', borderRadius: 16 }} />}
          <h1 style={{ fontFamily: 'Instrument Serif, serif', fontWeight: 400, fontSize: 30, lineHeight: 1.15 }}>{active.title}</h1>
          {/* A verified "More from" row below stands in for the plain byline link when it is the same account. */}
          {active.authorUrl && !active.authors?.some(a => a.acct.replace(/^@/, '').toLowerCase() === (active.handle ?? '').replace(/^@/, '').toLowerCase())
            ? <Link onClick={() => openFediProfile({ actor: active.authorUrl, acct: active.handle, name: active.author })} aria-label={`More from ${active.author}`} style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'inherit', margin: '4px 0 8px' }}>
                {active.avatar && <img src={active.avatar} alt="" width={36} height={36} referrerPolicy="no-referrer" onError={e => { e.currentTarget.style.display = 'none'; }} className="atlas-avatar" style={{ objectFit: 'cover' }} />}
                <span style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.3 }}><b style={{ fontSize: 14 }}>{active.author}</b><span style={{ opacity: .6, fontSize: 12 }}>{active.handle}</span></span>
              </Link>
            : null}
          <p style={{ opacity: .6, fontSize: 12 }}>{active.authorUrl ? '' : `${active.handle ?? ''} · `}{when(active.date)}</p>
          {/* Its authors as Atlas verified them on the page it was published at (article-origins.server.ts). */}
          {active.authors?.length ? <div className="atlas-article"><AuthorRows authors={active.authors} /></div> : null}
          {active.paragraphs.map((p, i) => <p key={i} style={{ lineHeight: 1.6 }}>{p}</p>)}
          <ArticleActions key={`${active.id}:${active.url}`} article={active} onClose={() => setOpen(null)} renderMobileReply={(post, close) => <MobileArticleReply key={post.id} post={post} onClosed={close} />} />
          <Button fill round external target="_blank" href={active.origin ?? active.url} style={{ marginTop: 16 }}>{active.origin ? `Open on ${hostOf(active.origin)}` : 'Open on Fedizen'}</Button>
        </Block>}
      </Page>
    </Popup>
  </>;
}

export function MobileFedizenFeed({visible=true}:{visible?:boolean}={}) {
  const f = useFedizen(visible);
  const actions = useMobilePostActions();
  const list = useRef<HTMLDivElement>(null);
  const latencyRoot=useFeedLatencyProbe({surface:'home-mobile',scope:f.userId,active:f.signedIn&&visible,ready:!!f.data?.connected&&!f.data.error&&!f.data.restored&&!f.data.savedAt,root:list});
  const live = visible && !!f.data?.connected && !f.data.error;
  const tl = useHomeTimeline(f.data, live, list, f.updatedAt, { restored: f.restored, drop: f.dropRestored });
  // Opens where the reader left Home, on this device or another (Fedizen's marker); keeps where they are.
  useReadingPosition(f.userId, 'home', tl.posts, list, live, { has: tl.hasOlder, loading: tl.loadingOlder, load: tl.loadOlder });
  // Home as shown is kept on this device, so a refresh opens on it (lib/home-snapshot).
  useKeepHome(f.userId, f.data, 'rest', tl.keepable, live);
  // No heading: the Following tab already names this feed.
  return <>
    {actions.error && <Block strong inset><p role="alert" style={{ margin: 0 }}>{actions.error}</p></Block>}
    {!f.signedIn ? <Block strong inset>Sign in to Atlas to see your Fedizen feed. <Link href="/auth" external>Sign in</Link></Block>
      : f.offline ? <Block strong inset>Waiting for a network connection to check Fedizen.</Block>
      : f.loading ? <Block strong inset>Loading your Fedizen feed…</Block>
      : f.queryError ? <Block strong inset>Atlas couldn’t check your Fedizen connection. <Link onClick={f.retry}>Try again</Link></Block>
      : !f.data?.connected || f.data.error === 'expired' ? <Block strong inset>
        <p style={{ marginTop: 0 }}>{f.data?.error === 'expired' ? 'Fedizen ended Atlas’s access. Connect again to keep reading.' : 'Connect your Fedizen account to see your timeline and notifications here, and to join groups and follow people from Atlas.'}</p>
        {f.embedded ? <Button fill round external target="_blank" href={`${window.location.origin}/app`}>Open Atlas in a new tab to connect</Button> : <Button fill round onClick={f.connect}>Connect Fedizen</Button>}
        {f.error && <p role="alert" style={{ color: 'var(--f7-theme-color)' }}>{f.error}</p>}
      </Block>
      : !tl.posts.length ? <Block strong inset>{f.data.error ? <>Fedizen couldn’t send your timeline right now. <Link onClick={f.retry}>Try again</Link></> : 'Your Fedizen timeline is empty.'}</Block>
      : <div ref={latencyRoot} className="atlas-home-list">
        {f.error && <Block strong inset><p role="alert" style={{ margin: 0 }}>{f.error}</p></Block>}
        {f.data.error && <Block strong inset>Fedizen couldn’t send your timeline right now. <Link onClick={f.retry}>Try again</Link></Block>}
        {f.data.restored && <Block strong inset><p role="status" style={{margin:0}}>Showing the kept timeline while Fedizen is checked.</p></Block>}
        {f.data.savedAt && <Block strong inset><p role="status" style={{ margin: 0 }}>{savedNote(f.data.savedAt)} <Link onClick={f.retry}>Try again</Link></p></Block>}
        {/* New posts wait here until asked for (Bonfire: "Show N new activities"; Mastodon: "N new items"). */}
        {tl.newCount > 0 && <div className="atlas-new-posts"><button type="button" onClick={tl.reveal} aria-label={newPostsLabel(tl.newCount, tl.gap, tl.faces)}><Icon ios="f7:arrow_up" md="material:arrow_upward" />{tl.faces.length ? <NewPostFaces faces={tl.faces} /> : <span>{tl.newCount === 1 ? '1 new post' : `${tl.newCount}${tl.gap ? '+' : ''} new posts`}</span>}</button></div>}
        {tl.posts.map(p => <div key={p.id} data-post-id={p.id}><MobilePostCard post={p} actions={actions} /></div>)}
        {tl.hasOlder && <MobileOlderFooter sentinel={tl.sentinel} loading={tl.loadingOlder} failed={tl.olderFailed} retry={() => void tl.loadOlder()} />}
      </div>}
    {visible&&(!f.signedIn || (!f.loading && !f.queryError && (!f.data?.connected || f.data.error === 'expired'))) && <MobilePublicFedizen />}
    {/* As desktop's Following: Atlas can stop using the Fedizen account (the grant is revoked at Fedizen too). */}
    {f.signedIn && f.data?.connected && <Block className="atlas-disconnect">
      <Link onClick={() => f7.dialog.create({ title: 'Disconnect Fedizen?', text: 'Atlas will stop reading and acting for your Fedizen account until you connect again.', buttons: [{ text: 'Cancel' }, { text: 'Disconnect', color: 'red', strong: true, onClick: () => void f.disconnect() }] }).open()} className={f.actionBusy ? 'disabled' : undefined}>{f.actionBusy ? 'Disconnecting…' : 'Disconnect Fedizen'}</Link>
    </Block>}
    {actions.sheet}
  </>;
}

/**
 * Phone: people asking to follow you, as one row above Activity (only while there are some) — their faces, how many,
 * and a chevron — that opens the list on its own page, as Instagram, Threads and Ivory do. A long list of requests
 * would otherwise push every notification off the screen.
 */
function MobileFollowRequests() {
  const r = useFollowRequests();
  if (!r.people.length && !r.readError) return null;
  const count = r.total || r.people.length;
  return <List strong inset dividers mediaList>
    <ListItem link="#" title="Follow requests" subtitle={r.readError ?? r.people.slice(0, 2).map(p => p.name).join(', ') + (count > 2 ? ` and ${count - 2} more` : '')}
      after={String(count)} onClick={() => pushPage('/follow-requests/')}>
      <span slot="media" className="atlas-request-faces" aria-hidden="true">{r.people.slice(0, 3).map(p => <RequestFace key={p.id} p={p} />)}</span>
    </ListItem>
  </List>;
}

function RequestFace({ p }: { p: { name: string; avatar?: string; actor?: string } }) {
  const face = useLiveAvatar(p.avatar, p.actor);
  return face.src ? <img src={face.src} alt="" width={40} height={40} referrerPolicy="no-referrer" onError={face.onError} /> : <span className="atlas-activity-initial">{p.name.charAt(0)}</span>;
}

/** Phone: Activity → Follow requests (a pushed page), each with Accept and Decline. */
export function FollowRequestsPage() {
  const r = useFollowRequests();
  const count = r.total || r.people.length;
  return <Page>
    <Navbar title="Follow requests" backLink backLinkShowText={false} />
    {r.readError && <Block>{r.readError}</Block>}
    {!r.people.length && !r.readError && <Block>No one is waiting for an answer.</Block>}
    {r.people.length > 0 && <List strong inset dividers mediaList>
      {r.people.map(p => <ListItem key={p.id} title={p.name} subtitle={p.handle}
        link="#" onClick={() => openFediProfile({ actor: p.actor, acct: p.acct, name: p.name })}>
        <span slot="media" className="atlas-activity-media"><RequestFace p={p} /></span>
        <span slot="footer" className="atlas-request-actions">
          <Button small fill round disabled={r.busyId === p.id} onClick={(e: { stopPropagation?: () => void }) => { e.stopPropagation?.(); r.answer(p.id, true); }}>Accept</Button>
          <Button small tonal round disabled={r.busyId === p.id} onClick={(e: { stopPropagation?: () => void }) => { e.stopPropagation?.(); r.answer(p.id, false); }}>Decline</Button>
        </span>
      </ListItem>)}
    </List>}
    {count > r.people.length && <BlockFooter>Showing the first {r.people.length} of {count}. Answer these to see more.</BlockFooter>}
    {r.error && <Block><p role="alert" style={{ margin: 0 }}>{r.error}</p></Block>}
  </Page>;
}

/** Activity tab: the person's real Fedizen notifications. `visible`: the tab is on screen (marks them read). */
export function MobileActivity({ visible = false }: { visible?: boolean }) {
  const f = useFedizen(visible);
  if(!visible)return null;
  if (!f.signedIn) return <Block strong inset>Sign in to Atlas to see who followed, mentioned or boosted you. <Link href="/auth" external>Sign in</Link></Block>;
  if(f.offline)return <Block strong inset>Waiting for a network connection to check Fedizen.</Block>;
  if (f.loading) return <Block strong inset>Loading your activity…</Block>;
  if(f.queryError)return <Block strong inset>Atlas couldn’t check your Fedizen connection. <Link onClick={f.retry}>Try again</Link></Block>;
  if (!f.data?.connected || f.data.error === 'expired') return <Block strong inset>
    <p style={{ marginTop: 0 }}>{f.data?.error === 'expired' ? 'Fedizen ended Atlas’s access. Connect again to see your activity.' : 'Connect your Fedizen account to see your notifications here, and to join groups and follow people from Atlas.'}</p>
    {f.embedded ? <Button fill round external target="_blank" href={`${window.location.origin}/app`}>Open Atlas in a new tab to connect</Button> : <Button fill round onClick={f.connect}>Connect Fedizen</Button>}
    {f.error && <p role="alert" style={{ color: 'var(--f7-theme-color)' }}>{f.error}</p>}
  </Block>;
  return <><MobileFollowRequests /><MobileGroupedActivity visible={visible} fallback={<MobileSingleActivity n={f.data.notices} />} /></>;
}

/** Single notifications, for a Fedizen that can't group them: each opens what it's about (notice-target.ts). */
function MobileSingleActivity({ n }: { n: FedizenNotice[] }) {
  if (!n.length) return <Block strong inset>No activity yet. Follows, mentions, likes and boosts on Fedizen will show up here.</Block>;
  const go = (t: NoticeTarget) => {
    if (t.kind === 'post') openPost({ statusId: t.statusId });
    else if (t.kind === 'profile') openFediProfile({ actor: t.person.actor, acct: t.person.acct, name: t.person.name });
    else if (t.kind === 'collection') openCollection(t.link);
  };
  return <List strong inset dividers mediaList className="atlas-activity">
    {n.map(x => {
      const i = noticeIcon[x.type] ?? { ios: 'f7:bell_fill', md: 'material:notifications' };
      const t = singleNoticeTarget(x);
      return <ListItem key={x.id} title={x.author} after={when(x.date)} text={x.text} {...(t ? { link: '#', onClick: (e: { preventDefault?: () => void }) => { e.preventDefault?.(); go(t); } } : {})}>
        <span slot="media" className="atlas-activity-media">
          {x.avatar ? <img src={x.avatar} alt="" width={40} height={40} referrerPolicy="no-referrer" /> : <span className="atlas-activity-initial" aria-hidden="true">{x.author.charAt(0)}</span>}
          <span className={`atlas-activity-kind atlas-activity-${x.type}`}><Icon ios={i.ios} md={i.md} /></span>
        </span>
      </ListItem>;
    })}
  </List>;
}

/** Phone: live public Fedizen posts, no sign-in needed. */
export function MobilePublicFedizen() {
  const q = useQuery({ queryKey: ['fedizen-public'], queryFn: () => getFedizenPublic(), staleTime: 60_000 });
  const list = q.data?.posts ?? [];
  return <>
    <BlockTitle>Live on Fedizen</BlockTitle>
    {q.isLoading ? <Block strong inset>Loading public posts…</Block>
      : q.isError || q.data?.error ? <Block strong inset>Fedizen couldn’t be reached right now. <Link onClick={() => q.refetch()}>Try again</Link></Block>
      : !list.length ? <Block strong inset>No public posts on Fedizen yet.</Block>
      : <FilterPlaceProvider place="public">{list.slice(0, 8).map(p => <MobileFilterGate key={p.id} post={p}><Card outline>
        <CardContent>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>{p.avatar && <img src={p.avatar} alt="" width={32} height={32} className="atlas-avatar" style={{ objectFit: 'cover' }} referrerPolicy="no-referrer" />}<span><b>{p.author}</b> <span style={{ opacity: .6 }}>{p.handle}</span></span></div>
          <AuthorWarning cw={p.cw} article={p.longform} credits={foldCredits(p).length ? <div className="atlas-article"><AuthorRows authors={foldCredits(p)} /></div> : null} after={p.credits?.length ? <div className="atlas-article"><AuthorRows authors={p.credits} /></div> : null} phone><PostBody post={p} onTag={openTag} limit={5} pStyle={{ lineHeight: 1.5, overflowWrap: 'anywhere' }} />
          {hasPostMedia(p) && <SensitiveMedia sensitive={p.sensitive} cta="Tap to view"><PostMediaView post={p} phone imageStyle={{ width: '100%', borderRadius: 12 }} /></SensitiveMedia>}</AuthorWarning>
        </CardContent>
        <CardFooter><span style={{ fontSize: 12, opacity: .6 }}>{when(p.date)}</span><Link external target="_blank" href={p.url}>Open</Link></CardFooter>
      </Card></MobileFilterGate>)}</FilterPlaceProvider>}
  </>;
}

/** Phone: Messages, opened from the top right. Direct conversations from Fedizen (Mastodon's conversations API, served by Bonfire). */
export function MessagesPopup({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const f = useFedizen(opened);
  const m = useFedizenMessages(opened && !!f.data?.connected);
  const list = m.data?.conversations ?? [];
  const body = !opened?null:!f.signedIn ? <Block strong inset>Sign in to Atlas to read your direct messages. <Link href="/auth" external>Sign in</Link></Block>
    : f.offline||m.offline ? <Block strong inset>Waiting for a network connection.</Block>
    : f.loading || m.loading ? <Block strong inset>Loading your messages…</Block>
    : f.queryError ? <Block strong inset>Atlas couldn’t check your Fedizen connection. <Link onClick={f.retry}>Try again</Link></Block>
    : !f.data?.connected || f.data.error === 'expired' || m.data?.error === 'expired' ? <Block strong inset>
      <p style={{ marginTop: 0 }}>{f.data?.connected ? 'Fedizen ended Atlas’s access. Connect again to read your messages.' : 'Connect your Fedizen account to read your direct messages here.'}</p>
      {f.embedded ? <Button fill round external target="_blank" href={`${window.location.origin}/app`}>Open Atlas in a new tab to connect</Button> : <Button fill round onClick={f.connect}>Connect Fedizen</Button>}
      {f.error && <p role="alert" style={{ color: 'var(--f7-theme-color)' }}>{f.error}</p>}
    </Block>
    : m.queryError || m.data?.error ? <Block strong inset>Fedizen couldn’t send your messages right now. <Link onClick={m.retry}>Try again</Link></Block>
    : !list.length ? <Block strong inset>No messages yet. Direct messages with people on Fedizen and across the fediverse show up here.</Block>
    : <List strong inset dividers mediaList className="atlas-activity">
      {list.map(c => {
        const who = c.people[0];
        const names = c.people.map(p => p.name).join(', ') || 'Just you';
        return <ListItem key={c.id} link={c.url ?? undefined} external={!!c.url} target={c.url ? '_blank' : undefined} title={names} after={when(c.date)} text={c.text || 'No text'} className={c.unread ? 'atlas-msg-unread' : undefined}>
          <span slot="media" className="atlas-activity-media">
            {who?.avatar ? <img src={who.avatar} alt="" width={40} height={40} referrerPolicy="no-referrer" /> : <span className="atlas-activity-initial" aria-hidden="true">{names.charAt(0)}</span>}
            {c.unread && <span className="atlas-msg-dot" aria-label="Unread" />}
          </span>
        </ListItem>;
      })}
    </List>;
  return <Popup opened={opened} onPopupClosed={onClose} swipeToClose>
    <Page>
      <Navbar title="Messages"><NavRight><Link iconOnly popupClose aria-label="Close"><Icon ios="f7:xmark" md="material:close" /></Link></NavRight></Navbar>
      {body}
    </Page>
  </Popup>;
}
