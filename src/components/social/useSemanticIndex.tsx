import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { postText } from '@/lib/content-filter';
import { dot, type EmbedKind } from '@/lib/semantic/vectors';
import type { ContentFilter } from '@/lib/content-filter';
import type { Similar } from '@/lib/filter-engine';
import { localEmbed, localState, localSupported, onLocalState, startLocal, stopLocal, type LocalState } from '@/lib/semantic/local-embedder';
import { useAtlasAuth } from './AuthState';
import { useAiRunner } from './useIntelligence';
import { semanticSessionEpoch, semanticSessionCurrent } from '@/lib/semantic/session-fence';
import { EMBEDDING_INDEX_KEYS } from '@/lib/semantic/embedding-keys';

/**
 * Atlas's semantic index (see src/lib/semantic): search by meaning over the posts you've been shown, emulating on the
 * web what ObjectBox's vector index does in a native app. Opt-in per device, with one of two engines:
 * - "device": Google's EmbeddingGemma running in this browser (downloaded once, ~200 MB); nothing leaves the device.
 * - "provider": the embedding model of the Intelligence key in use (OpenAI, Gemini, Mistral or Cloudflare), which sends
 *   the text of posts as they're indexed to that provider, as deep matching does for filters. Never direct messages.
 * The index itself, and the choice, stay on this device.
 */
export type Engine = 'device' | 'provider';

const PREF = (uid: string) => `atlas-semantic:${uid}`;
const PREF_EVENT = 'atlas-semantic-pref';
function readEngine(uid?: string): Engine | null {
  if (!uid) return null;
  try { const v = localStorage.getItem(PREF(uid)); return v === 'device' || v === 'provider' ? v : null; } catch { return null; }
}
export function setEngine(uid: string, engine: Engine | null) {
  try { if (engine) localStorage.setItem(PREF(uid), engine); else localStorage.removeItem(PREF(uid)); } catch { /* storage blocked: stays off */ }
  window.dispatchEvent(new Event(PREF_EVENT));
}
const onPref = (l: () => void) => { window.addEventListener(PREF_EVENT, l); window.addEventListener('storage', l); return () => { window.removeEventListener(PREF_EVENT, l); window.removeEventListener('storage', l); }; };

export function useEngine(): Engine | null {
  const { user } = useAtlasAuth();
  return useSyncExternalStore(onPref, () => readEngine(user?.id), () => null);
}
export const useLocalModel = (): LocalState => useSyncExternalStore(onLocalState, localState, () => ({ status: 'off' }) as LocalState);

export type Semantic = { ready: boolean; engine: Engine | null; model: string | null; embed: (texts: string[], kind: EmbedKind) => Promise<Float32Array[] | null> };

/** The engine in use, ready or not, and how to embed with it. */
export function useSemantic(): Semantic {
  const engine = useEngine();
  const local = useLocalModel();
  const runner = useAiRunner();
  const providerModel = runner.embeddingProvider ? (EMBEDDING_KEYS[runner.embeddingProvider] ?? null) : null;
  return useMemo((): Semantic => {
    if (engine === 'device') return {
      engine, model: LOCAL_INDEX_KEY, ready: local.status === 'ready',
      embed: (texts, kind) => localEmbed(texts, kind).catch(() => null),
    };
    if (engine === 'provider') return {
      engine, model: providerModel, ready: !!providerModel,
      embed: async (texts, kind) => (await runner.embed(texts, kind))?.vectors ?? null,
    };
    return { engine: null, model: null, ready: false, embed: async () => null };
  }, [engine, local.status, providerModel, runner]);
}

const LOCAL_INDEX_KEY = 'embeddinggemma-300m:256';
const EMBEDDING_KEYS: Record<string, string> = EMBEDDING_INDEX_KEYS;

/* ── Indexing the posts you're shown ───────────────────────────────────────────────────────────── */

const queue = new Map<string, FedizenPost>();
let flushing = false;
type IndexScope={uid:string;epoch:number;model:string;engine:Engine;s:Semantic};
let current:IndexScope|null=null;
let scopeVersion=0;
const scopeListeners=new Set<()=>void>();
const notifyScope=()=>{scopeVersion++;scopeListeners.forEach(l=>l());};
const subscribeScope=(l:()=>void)=>{scopeListeners.add(l);return()=>{scopeListeners.delete(l);};};
/** Mounted cards retry only when the indexing scope changes, not on every
 * provider render. No post is buffered before its owner scope is ready. */
export function useIndexScopeVersion(){return useSyncExternalStore(subscribeScope,()=>scopeVersion,()=>0);}
function retireIndex(){const changed=!!current;current=null;queue.clear();if(changed)notifyScope();}
const scopeCurrent=(scope:IndexScope)=>current===scope&&semanticSessionCurrent(scope.uid,scope.epoch)&&scope.s.ready;
function configureIndex(uid:string|undefined,s:Semantic){
  const epoch=uid?semanticSessionEpoch(uid):null;
  if(!uid||epoch===null||!s.model||!s.engine||!s.ready){retireIndex();return;}
  if(current?.uid===uid&&current.epoch===epoch&&current.model===s.model&&current.engine===s.engine){current.s=s;return;}
  queue.clear();current={uid,epoch,model:s.model,engine:s.engine,s};notifyScope();
}

/** Queues a post shown in a feed for the index (no-op unless an engine is ready). Direct messages never are. */
export function queueForIndex(p: FedizenPost) {
  if (!current || !scopeCurrent(current) || !p.statusId || p.visibility === 'direct') return;
  // Same-ID edits replace queued text; exact-input checks guard stored vectors.
  queue.set(p.id, p);
  if (queue.size > 200) queue.delete(queue.keys().next().value as string);
  void flush();
}

async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    const store = await import('@/lib/semantic/index-store');
    while (queue.size && current && scopeCurrent(current)) {
      const scope=current;
      await new Promise(r => setTimeout(r, 1500));
      if(!scopeCurrent(scope))continue;
      const {uid,model,s}=scope;
      const batch = [...queue.values()].slice(0, 16);
      batch.forEach(p => queue.delete(p.id));
      const texts=batch.map((p,n)=>({p,n,id:p.id,text:postText(p,1500)}));
      const have=await store.vectorsForText(uid,model,texts);
      if(!scopeCurrent(scope))continue;
      const todo=texts.filter(x=>!have.has(x.n)&&x.text.length>=12);
      if (!todo.length) continue;
      const vecs = await s.embed(todo.map(x => x.text), 'document');
      if(!scopeCurrent(scope))continue;
      if (!vecs || vecs.length !== todo.length || !vecs.every(validVector)) break; // the engine failed: stop until the next post is shown
      await store.addToIndex(uid,model,todo.map((x,i)=>({id:x.p.id,vec:vecs[i]!,post:x.p})),()=>scopeCurrent(scope));
    }
  } catch { /* storage blocked or full: the index is a convenience */ } finally { flushing = false; }
}

/**
 * Mounted once per app (DesktopHosts, AtlasMobileApp): keeps the chosen engine running for the indexer, starting the
 * on-device model (from the browser's cache after the first download) when that's the engine.
 */
export function SemanticIndexer() {
  const { user } = useAtlasAuth();
  const s = useSemantic();
  useEffect(() => {
    if (s.engine === 'device' && localSupported()) startLocal();
    if (s.engine !== 'device') stopLocal();
  }, [s.engine]);
  useEffect(() => { configureIndex(user?.id,s); if(current)void flush(); },[user?.id,s]);
  useEffect(()=>()=>{retireIndex();},[]);
  return null;
}

/** Similarity below which a post isn't offered as related. Cosine scores differ by model; this is a floor, not a tuning. */
const MIN_SCORE = 0.35;

/** Posts you've been shown that mean much the same as a search, best first (only with an engine ready). */
export function useSeenPostsLike(q: string) {
  const { user } = useAtlasAuth();
  const s = useSemantic();
  const term = q.trim();
  const r = useQuery({
    queryKey: ['semantic-seen', user?.id, s.model, term.toLowerCase()],
    queryFn: async () => {
      const [v] = (await s.embed([term], 'query')) ?? [];
      if (!v) return [];
      const { searchIndex } = await import('@/lib/semantic/index-store');
      return searchIndex<FedizenPost>(user!.id, s.model!, v, 12, MIN_SCORE);
    },
    enabled: !!user && s.ready && !!s.model && term.length >= 2, staleTime: 60_000,
  });
  return { posts: r.data ?? [], loading: r.isFetching, on: s.ready };
}

/* ── Keyword filters by meaning ────────────────────────────────────────────────────────────────── */

/**
 * Cosine floors for filters. A post at or above NEAR goes to the AI model to confirm (when there is one); at or above
 * CLOSE it's filtered even without one. Starting values for EmbeddingGemma-style query/document scores, not tuned.
 */
export const FILTER_NEAR = 0.4, FILTER_CLOSE = 0.55;

const filterVectors = new Map<string, Float32Array[]>();
const validVector = (v: Float32Array) => v instanceof Float32Array && v.length > 0 && v.every(Number.isFinite) && v.some(n => n !== 0);

/**
 * The filter engine's `similar` (filter-engine.ts) for the engine in use: each filter checked in context is embedded
 * once as a search (its words and its wordings); each post uses its vector from the index when it's there, and is
 * embedded otherwise. Null when the engine isn't ready.
 */
export function makeSimilar(uid: string, s: Semantic): Similar | undefined {
  if (!s.ready || !s.model) return undefined;
  const model = s.model;
  return async (posts, filters) => {
    const wanted = filters.filter(f => f.semantic);
    if (!wanted.length || !posts.length) return posts.map(p => ({ n: p.n, matches: [] }));
    const fv = await Promise.all(wanted.map(async (f: ContentFilter) => {
      const texts = [f.text, ...(f.expansions ?? []).slice(0, 8)].map(t => t.replace(/^#/, '')).filter(Boolean);
      const key = JSON.stringify([uid, s.engine, model, f.id, texts]);
      let v = filterVectors.get(key);
      if (!v) {
        v = (await s.embed(texts, 'query').catch(() => null)) ?? undefined;
        if (v?.length === texts.length && v.length && v.every(validVector)) {
          if (filterVectors.size >= 300) filterVectors.delete(filterVectors.keys().next().value!);
          filterVectors.set(key, v);
        } else v = undefined;
      }
      return { id: f.id, v };
    }));
    if (fv.some(x => !x.v?.length || x.v.some(v => !validVector(v)))) return null;
    const store = await import('@/lib/semantic/index-store');
    const known = await store.vectorsForText(uid, model, posts).catch(() => new Map<number, Float32Array>());
    const missing = posts.filter(p => !known.has(p.n) && p.text.trim().length > 0);
    if (missing.length) {
      const got = await s.embed(missing.map(p => p.text), 'document').catch(() => null);
      // An unavailable provider cannot invalidate exact, already-local vectors.
      if (got?.length === missing.length) missing.forEach((p, i) => {
        if (validVector(got[i]!)) known.set(p.n, got[i]!);
      });
    }
    // Missing/invalid evidence is withheld individually, never an empty
    // successful match and never a reason to discard other valid vectors.
    return posts.flatMap(p => {
      const pv = known.get(p.n);
      if (!pv || !validVector(pv) || fv.some(f => f.v!.some(v => v.length !== pv.length))) return [];
      const matches = fv.map(f => ({ id: f.id, score: Math.max(...f.v!.map(v => dot(v, pv))) }))
        .filter(m => m.score >= FILTER_NEAR).map(m => ({ id: m.id, strong: m.score >= FILTER_CLOSE }));
      return [{ n: p.n, matches }];
    });
  };
}
