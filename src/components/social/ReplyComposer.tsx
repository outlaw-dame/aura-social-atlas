import { useEffect, useRef } from 'react';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ElevatedComposerLayer } from '@/components/ui/composer-layer';
import { PostComposer } from './PostComposer';
import { usePublish } from './usePublish';

/**
 * Desktop: replying to a post opens the main composer (PostComposer, usePublish) with everything a post can carry —
 * photos, a video or a GIF with alt text, a poll, a content warning, sensitive media, mentions and hashtags — set up
 * for the reply (ReplyContext above it, the author and mentioned people first, the post's content warning and
 * audience). It's a dialog of its own, so it opens over a profile or any other dialog the post is in, and on pages
 * without the Compose button. Closing it drops the reply.
 */
export function ReplyComposer({ post, onClose, aboveArticle = false }: { post: FedizenPost | null; onClose: () => void; aboveArticle?: boolean }) {
  const publish = usePublish();
  const field = useRef<HTMLTextAreaElement>(null);
  const started = useRef<string | null>(null);
  useEffect(() => {
    if (!post) { started.current = null; return; }
    if (started.current === post.id) return;
    started.current = post.id;
    publish.startReply(post);
  }, [post]); // eslint-disable-line react-hooks/exhaustive-deps
  // Ready to type after the handles it starts with.
  useEffect(() => {
    if (!post) return;
    const t = setTimeout(() => { const el = field.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }, 30);
    return () => clearTimeout(t);
  }, [post, publish.canPost]);
  const close = () => { if (!publish.sending) { publish.reset(); onClose(); } };
  return <Dialog open={!!post} onOpenChange={o => { if (!o) close(); }}>
    <DialogContent overlayClassName={aboveArticle ? "z-[13999]" : undefined} className={`gap-0 overflow-hidden p-0 sm:max-w-xl${aboveArticle ? " z-[14000]" : ""}`}>
      {post && <>
        <DialogHeader className="border-b border-border px-4 py-3 text-left">
          <DialogTitle className="text-sm">Reply</DialogTitle>
          <DialogDescription className="sr-only">Reply to {post.author}. You can add photos, a video, a GIF, a poll or a content warning.</DialogDescription>
        </DialogHeader>
        {publish.canPost
          ? <ElevatedComposerLayer.Provider value={aboveArticle}><PostComposer publish={publish} inputRef={field} onPosted={() => onClose()} /></ElevatedComposerLayer.Provider>
          : <p className="p-4 text-sm text-muted-foreground">{publish.connectionUnavailable ? 'Replying is temporarily unavailable.' : publish.connected ? 'Reconnect Fedizen so Atlas can reply for you.' : 'Connect Fedizen to reply.'}</p>}
      </>}
    </DialogContent>
  </Dialog>;
}
