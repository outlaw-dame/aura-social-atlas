import type { IngestionCandidate } from './ingestion-candidates';

export const INGESTION_MAX_SUBSCRIPTIONS = 128;
export const INGESTION_MAX_PAGES = 6;
export const INGESTION_MAX_SCAN = 60;
export const INGESTION_MAX_ROWS = INGESTION_MAX_PAGES * 20;
export const INGESTION_MAX_HINTS = 240;
export const INGESTION_MAX_BYTES = 48_000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const validIngestionCursor = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 512 &&
  /^[A-Za-z0-9_.~=%-]{1,512}$/.test(encodeURIComponent(v));
export type IngestionProgress = {
  anchor: string | null;
  head: string | null;
  cursor: string | null;
  pages: number;
  gap: boolean;
};
export const initialIngestionProgress = (): IngestionProgress => ({anchor:null,head:null,cursor:null,pages:0,gap:false});

export function validateIngestionProgress(v: unknown): IngestionProgress | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const p=v as Record<string,unknown>;
  if(Object.keys(p).length!==5 ||
     !(p.anchor===null || typeof p.anchor==='string' && ID.test(p.anchor)) ||
     !(p.head===null || typeof p.head==='string' && ID.test(p.head)) ||
     !(p.cursor===null || validIngestionCursor(p.cursor)) ||
     typeof p.pages!=='number' || !Number.isInteger(p.pages) || p.pages<0 || p.pages>=INGESTION_MAX_SCAN ||
     typeof p.gap!=='boolean') return null;
  if(p.cursor===null ? p.head!==null || p.pages!==0 : p.anchor===null || p.head===null || p.pages<1) return null;
  return {anchor:p.anchor,head:p.head,cursor:p.cursor,pages:p.pages,gap:p.gap};
}

const same=(a:IngestionCandidate,b:IngestionCandidate)=>a.statusId===b.statusId &&
  a.actorId===b.actorId && a.handle.toLowerCase()===b.handle.toLowerCase();

/** Retain identity hints only, never extend an older observation's TTL.
 * Round robin by original host before the count/byte cap: a busy server
 * cannot alone evict all quieter origins. Exact duplicates merge, conflicting
 * identities are withheld. This is a bounded recent pool, not an archive. */
export function retainIngestionHints(fresh: readonly IngestionCandidate[], previous: readonly IngestionCandidate[], now: number) {
  const byObject=new Map<string,IngestionCandidate>(), conflicts=new Set<string>();
  for(const c of [...fresh,...previous]) {
    const seen=Date.parse(c.observedAt);
    if(!Number.isFinite(seen)||seen>now+5_000||now-seen>15*60_000) continue;
    const old=byObject.get(c.objectId);
    if(old && !same(old,c)) conflicts.add(c.objectId);
    else if(!old || seen>Date.parse(old.observedAt)) byObject.set(c.objectId,c);
  }
  const byHost=new Map<string,IngestionCandidate[]>();
  for(const c of [...byObject.values()].sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt))) {
    if(conflicts.has(c.objectId)) continue;
    let host:string;try{host=new URL(c.actorId).hostname;}catch{continue;}
    const queue=byHost.get(host)??[];queue.push(c);byHost.set(host,queue);
  }
  const candidates:IngestionCandidate[]=[];
  let bytes=2,limited=conflicts.size>0;
  const queues=[...byHost.values()];
  for(let i=0;queues.some(q=>i<q.length);i++){
    for(const q of queues){
      const c=q[i];if(!c)continue;
      const size=new TextEncoder().encode(JSON.stringify(c)).length+1;
      if(candidates.length>=INGESTION_MAX_HINTS || bytes+size>INGESTION_MAX_BYTES){limited=true;continue;}
      candidates.push(c);bytes+=size;
    }
  }
  return {candidates,limited};
}
