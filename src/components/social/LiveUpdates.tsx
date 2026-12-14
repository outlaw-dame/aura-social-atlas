import { useEffect, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { getViewerIngestionJournal } from '@/lib/spotlight.functions';
import { semanticSessionEpoch,semanticJournalSessionEpoch,semanticSessionCurrent } from '@/lib/semantic/session-fence';
import type { DiscoveryStreamPosition } from '@/lib/ingestion-journal-client';
import { stream as readStream } from '@durable-streams/client';
import { supabase } from '@/integrations/supabase/client';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { readSse } from '@/lib/live-events';
import { useAtlasAuth } from './AuthState';
import { markDeleted } from './useOwnPosts';
import { createIngestionReconciler, discoveryBatchRevision } from './ingestion-reconciliation';
import {observeDiscoveryPosition,clearDiscoveryPosition,observedDiscoveryPosition,retireDiscoveryJournal} from './discovery-journal-fence';
import {watchDiscoveryCheckpointPolicy} from './discovery-checkpoint-seed';
import {receiveSelectedDiscovery} from './selected-discovery-reconciliation';
import {currentLiveConnection,liveOffRetryable,nextLiveRetryDelay} from './live-connection-fence';
import { revokeOriginReplies } from './originRepliesCache';

/**
 * Live updates in place of polling (GET /api/live, src/lib/live.server.ts). Mounted once per app (DesktopHosts,
 * AtlasMobileApp). While the page is visible it keeps one stream open: a new post in Home goes to the feed's "N new
 * posts" (useHomeTimeline listens for LIVE_POST_EVENT), a deleted one disappears, notifications and messages refresh
 * Activity and Messages, and the unread count is kept for badges. Hidden pages close the stream; it reconnects with
 * backoff, and Home falls back to its own checks whenever there's no stream with posts.
 *
 * Where the server keeps streams (src/lib/live-hub.server.ts), the events come from the person's live hub, a Durable
 * Stream: this tab remembers how far it read (sessionStorage) and, coming back after hiding, a dropped connection or a
 * refresh, reads on from there, so nothing is missed. When it can't (a new hub, or the hub says Fedizen's side
 * dropped: `resync`), it does what a missed event would have needed: Home checks, Activity and Messages refresh.
 * Without it, /api/live as before.
 */
export const LIVE_POST_EVENT = 'atlas-live-post';
export const LIVE_NOTICE_EVENT = 'atlas-live-notification';
/** The live hub says an open conversation changed (detail: { statusId, gone }): read it again. */
export const LIVE_THREAD_EVENT = 'atlas-live-thread';

/** `hub`: the id of the person's live hub this tab reads, while it reads one (conversations ask it to watch them). */
type LiveState = { connected: boolean; posts: boolean; unseen: number | null; hub: string | null };
let state: LiveState = { connected: false, posts: false, unseen: null, hub: null };
const listeners = new Set<() => void>();
const set = (p: Partial<LiveState>) => { state = { ...state, ...p }; listeners.forEach(l => l()); };
const OFFSET_KEY = (uid: string) => `atlas-live-offset:${uid}`;
type Saved = { hub: string; offset: string };
function readSaved(uid: string): Saved | null {
  try { const v = JSON.parse(sessionStorage.getItem(OFFSET_KEY(uid)) ?? 'null') as Saved | null; return v && typeof v.hub === 'string' && typeof v.offset === 'string' ? v : null; } catch { return null; }
}
function save(uid: string, v: Saved) { try { sessionStorage.setItem(OFFSET_KEY(uid), JSON.stringify(v)); } catch { /* storage blocked: resumes from now */ } }

/** Only Atlas's own hub route: a URL from anywhere else is refused, so the sign-in token is never sent elsewhere. */
export function hubUrl(path: string, base: string): string {
  const u = new URL(path, base);
  if (u.origin !== new URL(base).origin || !/^\/api\/live-stream\/[0-9a-f-]{36}$/.test(u.pathname)) throw new Error('Unexpected live address');
  return u.toString();
}

/**
 * Asks the person's live hub to watch a conversation this tab has open, or to stop (live-hub.server.ts
 * watchConversation). `sub`: this tab's own lease. `sig`: what the tab read (thread-live.ts sigOfThread), so a watch the
 * hub starts (or starts again, after every lease ran out) starts from it; sent on every renewal. Whether it
 * watches now; false whenever it can't, and the tab reads the conversation itself as before.
 */
export async function watchConversationLive(hubId: string, statusId: string, sub: string, on: boolean, sig?: string): Promise<boolean> {
  try {
    const token = (await supabase.auth.getSession()).data.session?.access_token;
    if (!token) return false;
    const r = await fetch('/api/live-stream/watch', {
      method: 'POST', cache: 'no-store', keepalive: !on,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hubId, statusId, on, sub, ...(sig ? { sig } : {}) }),
    });
    return r.ok && on;
  } catch { return false; }
}

export const useLiveState = () => useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l); }; }, () => state, () => state);
/** For non-React code (the Home check rhythm): whether posts are arriving live. */
export const livePosts = () => state.connected && state.posts;

export function LiveUpdates() {
  const { user } = useAtlasAuth();
  const qc = useQueryClient();
  const journalFn=useServerFn(getViewerIngestionJournal);
  const sessionEpoch=user?semanticSessionEpoch(user.id):null;
  const journalEpoch=user?semanticJournalSessionEpoch(user.id):null;
  useEffect(() => {
    if (!user || typeof window === 'undefined' || typeof ReadableStream === 'undefined') return;
    let stop = false, ctrl: AbortController | null = null, wait = 2000, timer: ReturnType<typeof setTimeout> | undefined, off = false;
    const epoch=sessionEpoch;
    // A late close or callback from an aborted connection must not retire
    // its replacement's live position, offset or connection state.
    const connectionCurrent=(signal:AbortSignal)=>currentLiveConnection(signal,ctrl,stop,epoch!==null&&semanticSessionCurrent(user.id,epoch));
    const unwatch=import.meta.env.VITE_ATLAS_INGESTION_SPOTLIGHT==='enabled'?watchDiscoveryCheckpointPolicy(qc,user.id):()=>{};
    const discovery=createIngestionReconciler(qc,user.id,Date.now,{
      current:()=>epoch!==null&&semanticSessionCurrent(user.id,epoch),
      positionCurrent:(revision,position)=>{const v=observedDiscoveryPosition(qc,user.id);return v?.revision===revision&&v.position.hub===position.hub&&v.position.offset===position.offset;},
      read:receipt=>journalEpoch===null?Promise.resolve({state:'reset'}):journalFn({data:{expectedAtlasUserId:user.id,receipt}}),
    });
    let hubs: 'unknown' | 'yes' | 'no' = 'unknown';
    // The hub moved this tab to a fresh stream (`rotate`): read the new one from its start, nothing to catch up on.
    let rotated = false;
    // What a missed event would have needed: Home checks (LIVE_NOTICE_EVENT), Activity and Messages refresh.
    const resync = () => {
      if (stop) return;
      void revokeOriginReplies(qc, user.id).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: ['fedizen-notification-groups', user.id] });
      void qc.invalidateQueries({ queryKey: ['fedizen-messages', user.id] });
      window.dispatchEvent(new Event(LIVE_NOTICE_EVENT));
    };
    const scheduleReconnect=():void=>{
      clearTimeout(timer);
      if(stop||document.hidden||off)return;
      timer=setTimeout(()=>void connect(),wait);
      wait=nextLiveRetryDelay(wait);
    };
    const handle = (event: string, data: string) => {
      let d: Record<string, unknown>;
      try { d = JSON.parse(data) as Record<string, unknown>; } catch { return; }
      handleEvent(event, d);
    };
    const handleEvent = (event: string, d: Record<string, unknown>, position?:DiscoveryStreamPosition) => {
      if (stop) return;
      if(event==='discovery-revision'){
        if(epoch!==null&&semanticSessionCurrent(user.id,epoch))observeDiscoveryPosition(qc,user.id,d.revision,position);
        const selected=epoch!==null&&semanticSessionCurrent(user.id,epoch)&&receiveSelectedDiscovery(qc,user.id,d.revision,position);
        // Positive hints reconcile one active surface; expiry withdraws both.
        if(!selected||d.revision===null)void discovery.receive(d.revision,position).catch(()=>undefined);
        else void discovery.noteSelectedRevision(d.revision).catch(()=>undefined);
      }
      else if (event === 'moderation') void revokeOriginReplies(qc, user.id).catch(() => undefined);
      else if (event === 'resync') resync();
      else if (event === 'rotate') { rotated = true; retireDiscoveryJournal(qc,user.id); }
      else if (event === 'ready') { set({ connected: true, posts: d.posts === true }); wait = 2000; }
      else if (event === 'post' && d.post && typeof d.post === 'object') window.dispatchEvent(new CustomEvent<{ post: FedizenPost; edited: boolean }>(LIVE_POST_EVENT, { detail: { post: d.post as FedizenPost, edited: d.edited === true } }));
      else if (event === 'delete' && typeof d.id === 'string') markDeleted(d.id);
      else if (event === 'thread' && typeof d.statusId === 'string') window.dispatchEvent(new CustomEvent<{ statusId: string; gone: boolean }>(LIVE_THREAD_EVENT, { detail: { statusId: d.statusId, gone: d.gone === true } }));
      else if (event === 'notification') {
        void qc.invalidateQueries({ queryKey: ['fedizen-notification-groups', user.id] });
        void qc.invalidateQueries({ queryKey: ['fedizen-follow-requests'] });
        window.dispatchEvent(new Event(LIVE_NOTICE_EVENT));
      } else if (event === 'message') void qc.invalidateQueries({ queryKey: ['fedizen-messages', user.id] });
      else if (event === 'unseen' && typeof d.count === 'number') set({ unseen: d.count });
      else if (event === 'off') {
        // Temporary verification/transport failures are not a permanent
        // disconnect. Withdraw existing evidence on EVERY off signal.
        off=!liveOffRetryable(d.reason);
        retireDiscoveryJournal(qc,user.id);
        ctrl?.abort();ctrl=null;
        set({connected:false,posts:false,unseen:null,hub:null});
        void revokeOriginReplies(qc,user.id).catch(()=>undefined);
        scheduleReconnect();
      }
    };
    const bearer = async (signal:AbortSignal) => {
      if(!connectionCurrent(signal))throw Error('Live connection retired');
      const {data}=await supabase.auth.getSession();
      if(!connectionCurrent(signal)||data.session?.user.id!==user.id||!data.session.access_token)throw Error('Live session retired');
      return `Bearer ${data.session.access_token}`;
    };
    /** Reads the person's live hub from where this tab left off. 'no' when the server keeps no streams. */
    const fromHub = async (signal: AbortSignal): Promise<'no' | 'not-now' | 'read'> => {
      if(!connectionCurrent(signal))return 'not-now';
      clearDiscoveryPosition(qc,user.id);
      const s = await fetch('/api/live-stream/session', { headers: { Authorization: await bearer(signal) }, signal, cache: 'no-store' });
      if(!connectionCurrent(signal))return 'not-now';
      if (s.status === 404) return 'no';
      if (s.status === 503) return 'not-now';
      if (!s.ok) throw new Error(String(s.status));
      const { id, streamUrl, posts } = await s.json() as { id: string; streamUrl: string; posts?: boolean | null };
      if(!connectionCurrent(signal))return 'not-now';
      const saved = readSaved(user.id);
      // A hub this tab hasn't read: start from now, and catch up on whatever the old one would have brought.
      const offset = saved?.hub === id ? saved.offset : rotated ? '-1' : 'now';
      if (saved && saved.hub !== id && !rotated) resync();
      rotated = false;
      const res = await readStream<Record<string, unknown>>({
        url: hubUrl(streamUrl, window.location.href), live: 'sse', json: true, offset, signal,
        headers: { Authorization: ()=>bearer(signal) },
      });
      if(!connectionCurrent(signal))return 'not-now';
      set({ connected: true, hub: id, ...(typeof posts === 'boolean' ? { posts } : {}) });
      // Opening a hub transport is not proof that its upstream is ready.
      res.subscribeJson(batch => {
        if (!connectionCurrent(signal)) return;
        // Dispatch ordinary events in their original order. Reconcile
        // discovery once for the whole batch so earlier replayed revisions
        // cannot consume the in-flight slot before the final offset arrives.
        const revision=discoveryBatchRevision(batch.items);
        for(const e of batch.items){if(!connectionCurrent(signal))return;if(e&&typeof e.type==='string'&&e.type!=='discovery-revision')handleEvent(e.type,e);}
        if(!connectionCurrent(signal))return;
        if(revision!==undefined)handleEvent('discovery-revision',{revision},revision===null?undefined:{hub:id,offset:batch.offset});
        if(connectionCurrent(signal))save(user.id, { hub: id, offset: batch.offset });
      });
      await res.closed.finally(() => {if(connectionCurrent(signal)){retireDiscoveryJournal(qc,user.id);set({ hub: null });}});
      return 'read';
    };
    const connect = async ():Promise<void> => {
      if (stop || document.hidden || off || (ctrl&&!ctrl.signal.aborted)) return;
      clearTimeout(timer);
      const controller=new AbortController();ctrl=controller;
      const signal=controller.signal;
      try {
        // The hub when there is one; /api/live when the server keeps no streams, or this time if its stream server
        // didn't answer.
        const r = hubs === 'no' ? 'no' : await fromHub(signal);
        if(!connectionCurrent(signal))return;
        if (r === 'no') hubs = 'no';
        if (r === 'read') { hubs = 'yes'; throw new Error('hub read ended'); }
        const authorization=await bearer(signal);
        if(!connectionCurrent(signal))return;
        const res = await fetch('/api/live', { headers: { Authorization: authorization, Accept: 'text/event-stream' }, signal, cache: 'no-store' });
        if (!res.ok || !res.body) throw new Error(String(res.status));
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done||!connectionCurrent(signal)) break;
          const r = readSse(buf + value);
          buf = r.rest;
          for(const e of r.events){if(!connectionCurrent(signal))break;handle(e.event,e.data);}
        }
      } catch { /* dropped, or aborted: reconnect below */ }
      if(!connectionCurrent(signal))return;
      ctrl=null;set({ connected: false,hub:null });
      scheduleReconnect();
    };
    const visible = () => {
      if (document.hidden) { retireDiscoveryJournal(qc,user.id);ctrl?.abort(); clearTimeout(timer); set({ connected: false, hub: null }); }
      else if (!off && (!ctrl || ctrl.signal.aborted)) { void connect(); }
    };
    void connect();
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', visible);
    const restored=(event:PageTransitionEvent)=>{if(event.persisted)visible();};
    window.addEventListener('pageshow',restored);
    return () => { stop = true; unwatch();discovery.stop(); ctrl?.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', visible); window.removeEventListener('online', visible); window.removeEventListener('pageshow',restored); set({ connected: false, posts: false, unseen: null, hub: null }); };
  }, [user, qc,journalFn,sessionEpoch,journalEpoch]);
  return null;
}
