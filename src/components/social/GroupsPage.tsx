import { useNavigate } from '@tanstack/react-router';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { ArrowLeft, ArrowUpRight, Check, Copy, Hash, Lock, Megaphone, Search, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useGroup, useGroupMembership, useGroupsDirectory, useLatestInGroups } from './useGroups';
import { groupAccessLabel, groupHandle, groupMembersLine, matchesGroup, membershipLabel, type Group, type GroupPost } from '@/lib/groups';
import { FilterPlaceProvider, useVisibleGroups } from './useIntelligence';
import { FilterGate } from './FilterGate';
import { SensitiveMedia } from '@/components/social/SensitiveMedia';
import { PostBody as PostText } from './PostBody';
import { ViewableMedia } from './ViewableMedia';
import { viewerItems } from '@/lib/post-media';

const when = (d?: string) => (d ? new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');

/** Groups are rounded squares, people are circles. */
function GroupAvatar({ g, className = 'size-12' }: { g: Group; className?: string }) {
  const [broken, setBroken] = useState(false);
  return g.avatar && !broken
    ? <img onError={() => setBroken(true)} loading="lazy" src={g.avatar} alt="" referrerPolicy="no-referrer" className={`${className} shrink-0 atlas-avatar bg-secondary object-cover`} />
    : <span aria-hidden="true" className={`${className} social-avatar shrink-0 font-serif text-xl`}>{g.name.charAt(0)}</span>;
}

const wash = 'linear-gradient(135deg, color-mix(in oklab, var(--accent) 26%, var(--card)), color-mix(in oklab, var(--accent) 6%, var(--card)))';
/** The group's banner, or a soft wash of the accent when it has none (or it fails to load). */
function GroupBanner({ g, className }: { g: Group; className: string }) {
  const [broken, setBroken] = useState(false);
  return <div className={`${className} overflow-hidden`} aria-hidden="true" style={{ background: wash }}>
    {g.banner && !broken && <img src={g.banner} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} className="size-full object-cover" />}
  </div>;
}

function Access({ g }: { g: Group }) {
  const Icon = g.announcements ? Megaphone : g.membersOnlyContent ? Lock : Users;
  return <span className="inline-flex items-center gap-1"><Icon className="size-3" aria-hidden="true" />{groupAccessLabel(g)}</span>;
}

function Post({ p, showGroup }: { p: GroupPost; showGroup?: boolean }) {
  return <FilterPlaceProvider place="public"><FilterGate post={p}><PostBody p={p} showGroup={showGroup} /></FilterGate></FilterPlaceProvider>;
}

function PostBody({ p, showGroup }: { p: GroupPost; showGroup?: boolean }) {
  const navigate = useNavigate();
  return <article className="border-b border-border py-5">
    <p className="flex items-center gap-2 text-xs">
      {p.avatar ? <img src={p.avatar} alt="" referrerPolicy="no-referrer" className="size-8 atlas-avatar object-cover" /> : <span aria-hidden="true" className="social-avatar size-8 font-serif">{p.author.charAt(0)}</span>}
      <span className="min-w-0"><span className="font-semibold">{p.author}</span>{showGroup && p.group && <span className="text-muted-foreground"> in {p.group}</span>}
        <span className="block truncate text-muted-foreground">{p.handle}{p.date ? ` · ${when(p.date)}` : ''}</span></span>
    </p>
    <div className="mt-3 space-y-2 text-sm leading-relaxed [overflow-wrap:anywhere]"><PostText post={{ ...p, mentions: undefined }} limit={6} onTag={tag => void navigate({ to: '/tags/$tag', params: { tag } })} /></div>
    <SensitiveMedia>{p.image && <ViewableMedia items={viewerItems(p)}><img src={p.image} alt="" loading="lazy" referrerPolicy="no-referrer" className="mt-3 max-h-80 w-full rounded-2xl object-cover" /></ViewableMedia>}</SensitiveMedia>
    <a href={p.url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">Open on Fedizen<ArrowUpRight className="size-3" /></a>
  </article>;
}

/** Join / leave (follow, for an announcement channel) as you, on Fedizen. Leaving asks first. */
function MembershipButton({ g }: { g: Group }) {
  const m = useGroupMembership(g);
  const [confirming, setConfirming] = useState(false);
  const label = membershipLabel(g, m.state);
  const inGroup = m.state === 'member' || m.state === 'requested';
  const onClick = () => {
    if (m.state === 'failed') { m.retryStatus(); return; }
    if (m.state === 'signed-out') { window.location.assign('/auth'); return; }
    if (m.state === 'not-connected' || m.state === 'needs-permission' || m.state === 'expired') { void m.connect(); return; }
    if (inGroup) setConfirming(true); else m.join();
  };
  const disabled = m.busy || m.state === 'loading' || (m.state === 'none' && g.joinMode === 'invite' && !g.announcements);
  return <div className="mb-1 flex flex-col items-end gap-1">
    <div className="flex items-center gap-2">
      {confirming ? <>
        <span className="text-xs text-muted-foreground">{m.state === 'requested' ? 'Cancel your request?' : g.announcements ? 'Unfollow?' : 'Leave this group?'}</span>
        <Button variant="outline" size="sm" className="rounded-full" onClick={() => setConfirming(false)}>Keep</Button>
        <Button variant="destructive" size="sm" className="rounded-full" onClick={() => { setConfirming(false); m.leave(); }}>{m.state === 'requested' ? 'Cancel request' : g.announcements ? 'Unfollow' : 'Leave'}</Button>
      </> : <>
        <Button variant={inGroup ? 'outline' : 'default'} className="rounded-full" disabled={disabled} onClick={onClick}>{inGroup && <Check />}{m.busy ? '…' : label}</Button>
        <Button asChild variant="ghost" size="icon" className="rounded-full" title="Open on Fedizen"><a href={g.url} target="_blank" rel="noopener noreferrer" aria-label="Open on Fedizen"><ArrowUpRight /></a></Button>
      </>}
    </div>
    {m.error && <p role="alert" className="text-xs text-destructive">{m.error}</p>}
    {m.state === 'needs-permission' && !m.error && <p className="text-xs text-muted-foreground">Atlas needs your OK to join groups for you.</p>}
  </div>;
}

const note = (children: React.ReactNode) => <div className="rounded-2xl border border-border p-6 text-sm text-muted-foreground">{children}</div>;

/** After Bonfire's own /groups: Directory (search, then every group Fedizen knows, a page at a time) or Latest updates. */
function Directory() {
  const [view, setView] = useState<'directory' | 'latest'>('directory');
  const [query, setQuery] = useState('');
  const dir = useGroupsDirectory();
  const latest = useLatestInGroups(view === 'latest');
  // Your keyword filters and blocked servers apply to groups as to posts: a group they catch isn't listed.
  const visible = useVisibleGroups(dir.groups);
  const shown = visible.filter(g => matchesGroup(g, query));
  const tab = (v: typeof view, label: string) => <button type="button" role="tab" aria-selected={view === v} onClick={() => setView(v)}
    className={`h-8 rounded-full px-4 text-sm transition-colors ${view === v ? 'social-selected font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>{label}</button>;
  return <>
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-5">
      <div role="tablist" aria-label="Groups view" className="inline-flex gap-1 rounded-full bg-secondary/60 p-1">{tab('directory', 'Directory')}{tab('latest', 'Latest updates')}</div>
      {view === 'directory' && <label className="flex h-9 w-full max-w-xs items-center gap-2 rounded-full border border-border bg-card px-3 sm:w-72">
        <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="sr-only">Search groups</span>
        <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search groups" className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground" />
      </label>}
    </div>
    {view === 'latest' ? (latest.isLoading ? note('Loading the latest posts…')
      : latest.isError || latest.data?.error ? note(<>Recent posts couldn’t be loaded. <Button variant="link" size="sm" className="px-1" onClick={() => latest.refetch()}>Try again</Button></>)
      : latest.data?.latest.length ? <div>{latest.data.latest.map(p => <Post key={p.id} p={p} showGroup />)}</div>
      : note('No posts in groups yet.'))
    : dir.isLoading ? note('Loading groups from Fedizen…')
    : dir.firstFailed ? note(<>Fedizen couldn’t be reached right now. <Button variant="link" size="sm" className="px-1" onClick={() => dir.refetch()}>Try again</Button></>)
    : !dir.groups.length ? <div className="py-16 text-center"><Users className="mx-auto mb-4 size-8 text-muted-foreground" strokeWidth={1.5} /><h2 className="font-serif text-2xl">No groups yet.</h2><p className="mx-auto mt-3 max-w-xs text-sm text-muted-foreground">Groups on Fedizen, and those it follows on Lemmy, Mbin and other servers, will appear here.</p></div>
    : <>
      {shown.length ? <ul className="grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-2">
        {shown.map(g => <li key={g.id}>
          <GroupCard g={g} />
        </li>)}
      </ul> : note(<>No loaded groups match “{query.trim()}”.{dir.hasNextPage ? ' Load more to keep looking.' : ''}</>)}
      {dir.hasNextPage && <div className="mt-6 flex justify-center"><Button variant="outline" className="rounded-full" onClick={() => dir.fetchNextPage()} disabled={dir.isFetchingNextPage}>{dir.isFetchingNextPage ? 'Loading…' : 'Show more groups'}</Button></div>}
      {dir.failed && !dir.firstFailed && <p className="mt-3 text-center text-sm text-muted-foreground">More groups couldn’t be loaded. <Button variant="link" size="sm" className="px-1" onClick={() => dir.fetchNextPage()}>Try again</Button></p>}
      <p className="mt-4 text-xs text-muted-foreground">Groups federate across the fediverse, so communities from Lemmy, Mbin and Mobilizon that Fedizen follows show up here too.</p>
    </>}
  </>;
}

function Detail({ id }: { id: string }) {
  const q = useGroup(id);
  const [showAnyway, setShowAnyway] = useState(false);
  const loaded = q.data?.group ? [q.data.group] : NO_GROUPS;
  const filteredOut = useVisibleGroups(loaded).length < loaded.length;
  const visibleTopics = useVisibleGroups(q.data?.group ? q.data.topics : NO_GROUPS);
  const back = <Button asChild variant="ghost" size="sm" className="mb-4 -ml-2 text-muted-foreground"><Link to="/groups"><ArrowLeft />All groups</Link></Button>;
  if (q.isLoading) return <>{back}{note('Loading group…')}</>;
  if (!q.data || !q.data.group) return <>{back}{note(q.data?.error === 'not-found' ? 'This group can’t be opened. It may be private or archived.' : 'Fedizen couldn’t be reached right now.')}</>;
  // Opened on purpose (a link): a group your filters catch says so first, as a filtered post does on a profile.
  if (filteredOut && !showAnyway) return <>{back}<div className="py-16 text-center"><h2 className="font-serif text-2xl">Hidden by your filters</h2>
    <p className="mx-auto mt-3 max-w-xs text-sm text-muted-foreground">This group’s name or description matches one of your keyword filters, or it is on a server you block.</p>
    <Button variant="outline" className="mt-5 rounded-full" onClick={() => setShowAnyway(true)}>Show anyway</Button></div></>;
  const { group: g, posts } = q.data;
  const topics = visibleTopics;
  const handle = groupHandle(g);
  return <div className="animate-float-up">
    {back}
    <GroupBanner g={g} className="h-36 rounded-3xl sm:h-48" />
    <header className="px-2 sm:px-6">
      <div className="-mt-10 flex items-end justify-between gap-4">
        <GroupAvatar g={g} className="size-20 border-4 border-background" />
        <MembershipButton g={g} />
      </div>
      <h1 className="mt-3 font-serif text-4xl leading-tight [overflow-wrap:anywhere]">{g.name}</h1>
      {handle && <button type="button" title="Copy the address" onClick={() => { void navigator.clipboard?.writeText(handle).catch(() => undefined); }} className="mt-1 inline-flex items-center gap-1 text-sm text-muted-foreground [overflow-wrap:anywhere] hover:text-foreground">{handle}<Copy className="size-3" aria-hidden="true" /></button>}
      <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted-foreground">{groupMembersLine(g) && <span>{groupMembersLine(g)}</span>}<Access g={g} /></p>
      {g.summary.length > 0 && <div className="mt-4 max-w-2xl space-y-2 text-sm leading-relaxed">{g.summary.map((t, i) => <p key={i}>{t}</p>)}</div>}
      {!!topics.length && <div className="mt-5 flex flex-wrap gap-2" aria-label="Topics">{topics.map(t => <Button key={t.id} asChild variant="outline" size="sm" className="rounded-full"><Link to="/groups" search={{ group: t.id }}><Hash className="size-3" />{t.name}</Link></Button>)}</div>}
    </header>
    <section className="mt-10"><h2 className="mb-2 font-serif text-2xl italic">Latest posts</h2>
      {g.membersOnlyContent && <p className="mb-4 text-sm text-muted-foreground">Posts here are for members. Join to read them.</p>}
      {q.data.postsError ? <p className="text-sm text-muted-foreground">Posts couldn’t be loaded. <Button variant="link" size="sm" className="px-1" onClick={() => q.refetch()}>Try again</Button></p>
        : posts.length ? posts.map(p => <Post key={p.id} p={p} />) : <p className="text-sm text-muted-foreground">No public posts here yet.</p>}
    </section>
  </div>;
}

/** Desktop Groups: Fedizen's group directory (Bonfire v1.1.0-rc.1), or one group when `groupId` is set. */
export function GroupsPage({ groupId }: { groupId?: string }) {
  return groupId ? <Detail id={groupId} /> : <Directory />;
}

/** A group as a card that opens it: banner, avatar, name, members and who may join. */
export function GroupCard({ g }: { g: Group }) {
  return (
      <Link to="/groups" search={{ group: g.id }} className="group/card block h-full overflow-hidden rounded-2xl border border-border bg-card transition-shadow hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <GroupBanner g={g} className="h-20" />
        <span className="flex gap-4 px-4 pb-4">
          <GroupAvatar g={g} className="-mt-6 size-14 border-4 border-card" />
          <span className="min-w-0 pt-2">
            <span className="block font-semibold [overflow-wrap:anywhere]">{g.name}</span>
            <span className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted-foreground">{groupMembersLine(g) && <span>{groupMembersLine(g)}</span>}<Access g={g} /></span>
            {g.summary[0] && <span className="mt-2 line-clamp-2 block text-sm text-muted-foreground">{g.summary[0]}</span>}
          </span>
        </span>
      </Link>
  );
}
const NO_GROUPS: Group[] = [];
