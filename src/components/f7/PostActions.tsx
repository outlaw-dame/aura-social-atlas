import { useEffect, useState } from 'react';
import { Block, Button, Link, Sheet, f7 } from 'framework7-react';
import type { FedizenPost } from '@/lib/fedizen-feed';
import type { useSaveToggle } from '@/components/social/useFedizenLibrary';
import { sharePost, useReactions } from '@/components/social/usePostActions';
import { Ellipsis } from 'lucide-react';
import { PostActionBar } from '@/components/social/PostActionBar';
import { useAtlasAuth } from '@/components/social/AuthState';
import { useFilterLikeThis } from '@/components/social/useFilterLikeThis';
import { useIsMe } from '@/components/social/useFediProfile';
import { useDeletePost, useEditPost, useWhoReacted } from '@/components/social/useOwnPosts';
import { useModerationActions } from './useModerationActions';
import { openFediProfile } from '@/lib/fedi-profile';
import { MAX_CW, MAX_TEXT } from '@/lib/compose-media';

type Save = ReturnType<typeof useSaveToggle>;

function hostOf(url: string): string | null {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
}
type Reactions = ReturnType<typeof useReactions>;

/**
 * Phone: the standard post actions — Reply, Boost, Like, Save, and More with Share — laid out and confirmed as on
 * desktop (PostActionBar). Reply, Boost, Like and Save act on Fedizen as the person (signed in, connected); Share works
 * for everyone. A post Fedizen's API can't address (no status id) offers More only.
 */
export function MobilePostActions({ post: p, save, reactions, onReply }: { post: FedizenPost; save: Save; reactions: Reactions; onReply: (p: FedizenPost) => void }) {
  const acts = !!p.statusId && reactions.canAct;
  const like = reactions.state(p, 'like'), boost = reactions.state(p, 'boost');
  const saved = save.isSaved(p);
  const boostable = p.visibility !== 'private' && p.visibility !== 'direct';
  const { user } = useAtlasAuth();
  const like_ = useFilterLikeThis();
  /** "Filter posts like this": a first draft from the AI model (or the post's hashtag), edited before it's added. */
  const filterLikeThis = async () => {
    const wait = f7.dialog.preloader('Thinking…');
    const d = await like_.draft(p);
    wait.close();
    f7.dialog.prompt(d.error ?? 'A word, phrase, #hashtag or topic. Change it any time in Keyword filters.', 'Filter posts like this', async v => {
      const err = await like_.add(v, 'hide');
      f7.toast.create({ text: err ?? 'Filter added', closeTimeout: 1500 }).open();
    }, () => {}, d.text);
  };
  // Your own posts: Edit and Delete, as Mastodon offers them.
  const mine = useIsMe(p.acct) && !!p.statusId;
  const [editing, setEditing] = useState(false);
  const del = useDeletePost();
  const confirmDelete = () => f7.dialog.confirm('It’s removed from Fedizen and from the servers it reached. This can’t be undone.', 'Delete this post?', async () => {
    const ok = await del.remove(p.statusId!);
    f7.toast.create({ text: ok ? 'Post deleted' : del.error ?? 'Couldn’t delete it. Try again.', closeTimeout: 1800 }).open();
  });
  // Someone else's post: who reacted, mute its author, report it.
  const [reactors, setReactors] = useState<'like' | 'boost' | null>(null);
  const other = !!user && !!p.statusId && !mine && !!(p.authorId || p.acct);
  const mod = useModerationActions({ name: p.author, acct: p.acct, accountId: p.authorId, statusId: p.statusId }, other);
  const more = () => f7.actions.create({ buttons: [[
    { text: typeof navigator !== 'undefined' && 'share' in navigator ? 'Share' : 'Copy link', onClick: async () => { if ((await sharePost(p)) === 'copied') f7.toast.create({ text: 'Link copied', closeTimeout: 1500 }).open(); } },
    // The post's own page, now that tapping it (or its time) opens the conversation in Atlas.
    ...(hostOf(p.url) ? [{ text: `Open on ${hostOf(p.url)}`, onClick: () => { window.open(p.url, '_blank', 'noopener,noreferrer'); } }] : []),
    ...(user && p.statusId && p.counts?.likes ? [{ text: 'Liked by…', onClick: () => setReactors('like') }] : []),
    ...(user && p.statusId && p.counts?.boosts ? [{ text: 'Boosted by…', onClick: () => setReactors('boost') }] : []),
    ...(user && !mine ? [{ text: 'Filter posts like this', onClick: () => void filterLikeThis() }] : []),
    ...(mine ? [{ text: 'Edit', onClick: () => setEditing(true) }, { text: 'Delete', color: 'red', onClick: confirmDelete }] : []),
  ], ...(mod.buttons.length ? [mod.buttons] : []), [{ text: 'Cancel', strong: true }]] }).open();
  return <>
    <PostActionBar post={p} save={save} reactions={reactions} onReply={onReply}
      more={<button type="button" className="atlas-act-more" aria-label="More" onClick={more}><Ellipsis aria-hidden="true" /></button>} />
    {editing && <EditSheet statusId={p.statusId!} onClose={() => setEditing(false)} />}
    {reactors && <ReactorsSheet statusId={p.statusId!} kind={reactors} onClose={() => setReactors(null)} />}
  </>;
}


/** Phone: edit one of your posts (text and content warning, from the post's source), as on desktop. */
function EditSheet({ statusId, onClose }: { statusId: string; onClose: () => void }) {
  const e = useEditPost(statusId);
  const [text, setText] = useState(''), [cw, setCw] = useState('');
  useEffect(() => { if (e.text !== undefined) { setText(e.text); setCw(e.cw ?? ''); } }, [e.text, e.cw]);
  const save = async () => { if (await e.save(text, cw)) { f7.toast.create({ text: 'Post edited', closeTimeout: 1500 }).open(); onClose(); } };
  return <Sheet opened onSheetClosed={onClose} swipeToClose backdrop style={{ height: 'auto' }} className="atlas-reply-sheet">
    <Block>
      <div style={{ fontWeight: 600, fontSize: 17 }}>Edit post</div>
      <p className="atlas-reply-quote">People who saw it will see that it was edited. Images and who can see it stay as posted.</p>
    </Block>
    {e.loading ? <Block>Loading your post…</Block> : e.loadError ? <Block><p role="alert" style={{ margin: 0 }}>{e.loadError}</p></Block> : <>
      <Block className="atlas-reply-cw"><label>Content warning (optional)<input value={cw} onChange={ev => setCw(ev.target.value)} maxLength={MAX_CW} /></label></Block>
      <Block className="atlas-reply-field"><textarea className="atlas-edit-text" value={text} onChange={ev => setText(ev.target.value)} maxLength={MAX_TEXT} rows={6} aria-label="Your post" autoFocus /></Block>
    </>}
    {e.error && <Block><p role="alert" style={{ margin: 0 }}>{e.error}</p></Block>}
    <Block style={{ display: 'flex', gap: 8 }}>
      <Button tonal style={{ flex: 1 }} onClick={onClose}>Cancel</Button>
      <Button fill style={{ flex: 1 }} disabled={e.loading || !!e.loadError || (!text.trim() && !cw.trim()) || e.saving} onClick={() => void save()}>{e.saving ? 'Saving…' : 'Save'}</Button>
    </Block>
  </Sheet>;
}

/** Phone: who liked or boosted a post; tapping someone opens their profile in Atlas. */
function ReactorsSheet({ statusId, kind, onClose }: { statusId: string; kind: 'like' | 'boost'; onClose: () => void }) {
  const w = useWhoReacted(statusId, kind);
  return <Sheet opened onSheetClosed={onClose} swipeToClose backdrop style={{ height: 'auto', maxHeight: '75vh' }} className="atlas-reply-sheet">
    <Block><div style={{ fontWeight: 600, fontSize: 17 }}>{kind === 'like' ? 'Liked by' : 'Boosted by'}</div></Block>
    {w.loading ? <Block>Loading…</Block>
      : w.error ? <Block><p role="alert" style={{ margin: 0 }}>{w.error}</p></Block>
      : !w.people.length ? <Block>{kind === 'like' ? 'No likes Fedizen knows of yet.' : 'No boosts Fedizen knows of yet.'}</Block>
      : <ul className="atlas-reactors">{w.people.map(x => <li key={x.id}>
          <button type="button" onClick={() => { onClose(); openFediProfile({ actor: x.actor, acct: x.acct, name: x.name }); }}>
            {x.avatar ? <img src={x.avatar} alt="" width={40} height={40} referrerPolicy="no-referrer" className="atlas-reactor-face" /> : <span aria-hidden="true" className="atlas-reactor-face atlas-boost-initial">{x.name.charAt(0)}</span>}
            <span><b>{x.name}</b><small>{x.handle}</small></span>
          </button>
        </li>)}</ul>}
  </Sheet>;
}
