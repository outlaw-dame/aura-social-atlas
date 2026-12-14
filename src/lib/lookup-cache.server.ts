/**
 * Public lookups kept in Supabase (server only), so they outlive the server's memory.
 *
 * The server's memory starts empty after every restart and deploy (and, while staging ran with Railway App Sleeping,
 * on every wake: nine in nine hours on 25 Nov 2026). The in-memory caches for actors' avatars, article credits and
 * Voices to know then refill from dozens of other servers while the person waits. These helpers are a second level
 * behind those memory caches:
 * - read: one query for all the keys a page needs, given at most READ_BUDGET_MS; a slow or failing database just
 *   means the lookups go to the network as before;
 * - write: batched (WRITE_DELAY_MS) and fire-and-forget, never awaited by a page;
 * - public data only (table atlas_lookup_cache, supabase/migrations/20261125000000_lookup_cache.sql): never anything
 *   about an Atlas account or a Fedizen session;
 * - if the table isn't there yet (the migration not applied), it stops trying for 10 min at a time and says so once.
 */
export type LookupKind = 'avatar' | 'authors' | 'voices' | 'voice-avatars';

const READ_BUDGET_MS = 400;
const WRITE_DELAY_MS = 1000;
const MAX_KEY = 2048;
const MAX_VALUE_BYTES = 60_000;
const MAX_READS=4,MAX_QUEUE=500,WRITE_BUDGET_MS=2500;
const OFF_FOR_MS = 10 * 60_000;

let offUntil = 0;
let warned = false;
type Row = { kind: LookupKind; key: string; value: unknown; expires_at: string };
let queue=new Map<string,Row>();
let activeReads=0;
let writing:Promise<void>|null=null;
let flushing: ReturnType<typeof setTimeout> | null = null;

type Db = { from: (t: string) => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
let dbFor: () => Promise<Db> = async () => (await import('@/integrations/supabase/client.server')).supabaseAdmin as unknown as Db;

function turnOff(why: string, code?: string) {
  offUntil = Date.now() + OFF_FOR_MS;
  if (!warned || code === '42P01') { warned = true; console.warn('Lookup cache unavailable', { why, code }); }
}

/** The kept values for `keys` that haven't expired. Missing or slow: an empty map, never an error. */
export async function readLookups<T>(kind: LookupKind, keys: readonly string[], now = Date.now()): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  const wanted = [...new Set(keys)].filter(k => k && k.length <= MAX_KEY).slice(0, 100);
  if (!wanted.length || now < offUntil || activeReads>=MAX_READS) return out;
  activeReads++;
  const controller=new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  const deadline=new Promise<void>(resolve=>{timer=setTimeout(()=>{controller.abort();resolve();},READ_BUDGET_MS);});
  const read = (async () => {
    const db = await dbFor();
    if(controller.signal.aborted)return;
    const { data, error } = await db.from('atlas_lookup_cache').select('key, value').eq('kind', kind).in('key', wanted).gt('expires_at', new Date(now).toISOString()).abortSignal(controller.signal);
    if(controller.signal.aborted)return;
    if (error) { turnOff('read', error.code); return; }
    const allowed=new Set(wanted);
    for (const r of (data ?? []) as { key: string; value: T }[]) if(allowed.has(r.key))out.set(r.key, r.value);
  })().catch(() => {if(!controller.signal.aborted)turnOff('read');}).finally(()=>{activeReads--;});
  try{await Promise.race([read,deadline]);return new Map(out);}
  finally{clearTimeout(timer);}
}

/** Keeps `value` for `key` until `ttlMs` from now. Batched; failures are ignored (the memory cache still has it). */
export function writeLookup(kind: LookupKind, key: string, value: unknown, ttlMs: number, now = Date.now()) {
  if (!key || key.length > MAX_KEY || now < offUntil) return;
  if(!Number.isFinite(now)||!Number.isFinite(ttlMs)||ttlMs<=0||!Number.isFinite(now+ttlMs)||Math.abs(now+ttlMs)>8.64e15)return;
  let encoded:string|undefined;
  try { encoded=JSON.stringify(value); } catch { return; }
  if(!encoded||new TextEncoder().encode(encoded).length>MAX_VALUE_BYTES)return;
  // Capture the value now, not a mutable object retained until the flush.
  const id=`${kind}\n${key}`;
  queue.delete(id);
  queue.set(id,{kind,key,value:JSON.parse(encoded),expires_at:new Date(now+ttlMs).toISOString()});
  while(queue.size>MAX_QUEUE)queue.delete(queue.keys().next().value!);
  schedule();
}
function schedule(){
  if(!writing&&queue.size&&!flushing)flushing=setTimeout(()=>void flush(),WRITE_DELAY_MS);
}
function flush():Promise<void>{
  if(flushing)clearTimeout(flushing);
  flushing=null;
  if(writing)return writing;
  if(Date.now()<offUntil){queue.clear();return Promise.resolve();}
  const rows=[...queue.values()].filter(r=>Date.parse(r.expires_at)>Date.now());
  queue.clear();
  if(!rows.length)return Promise.resolve();
  writing=(async()=>{
    try {
      const db=await dbFor();
      const {error}=await db.from('atlas_lookup_cache').upsert(rows,{onConflict:'kind,key'}).abortSignal(AbortSignal.timeout(WRITE_BUDGET_MS));
      if(error)return turnOff('write',error.code);
      // Expiry cleanup is best effort and never overlaps another local flush.
      if(Math.random()<.05)await db.from('atlas_lookup_cache').delete().lt('expires_at',new Date().toISOString()).abortSignal(AbortSignal.timeout(WRITE_BUDGET_MS));
    }catch{turnOff('write');}
  })().finally(()=>{writing=null;schedule();});
  return writing;
}

/** For tests: a stand-in database, and a clean start. */
export function _setLookupDb(f: () => Promise<Db>) { dbFor = f; }
export async function _flushLookups() { if (flushing) clearTimeout(flushing); await flush(); }
export function _resetLookups() { offUntil = 0; warned = false; queue.clear(); if (flushing) clearTimeout(flushing); flushing = null; }
