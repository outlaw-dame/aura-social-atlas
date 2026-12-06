/**
 * Atlas's semantic index on the web: what ObjectBox's on-device vector index does in a native app, kept in this
 * browser's IndexedDB. Browser-only.
 *
 * Each entry is a post the person was shown (feeds, groups, profiles, search), its unit vector from one embedding
 * model, and the post itself so a search can show it again. Entries are kept per Atlas user and per model (vectors of
 * different models can't be compared); the oldest go first past MAX_PER_INDEX. Nothing here leaves the device: a
 * search reads it in place (a full scan; see vectors.ts). Signing out of Atlas, or "Clear" in Settings, empties it.
 */
import { nearest } from './vectors';
import { postText, type FilterablePost } from '../content-filter';

// v3 changes checkpoint cleanup semantics, not the posts schema. Prevent
// an older v2 writer from reopening and clearing only the Recent slot.
const DB = 'atlas-semantic', VERSION = 3, STORE = 'posts';
export const DISCOVERY_CHECKPOINT_STORE='discovery-checkpoints';
export const DISCOVERY_CHECKPOINT_FENCE='__withdrawal_fence__';
export type DiscoveryCheckpointSlot='recent'|'selected';
export function discoveryCheckpointKey(owner:string,slot:DiscoveryCheckpointSlot):string{
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner)|| (slot!=='recent'&&slot!=='selected'))throw Error('Invalid discovery checkpoint address');
  return slot==='recent'?owner:owner+'|selected';
}
/** Rotate a database-local nonce and delete the owner's checkpoint atomically.
 * No owner-specific tombstone is retained after account cleanup. The nonce
 * fences the absent -> withdrawn -> absent (ABA) cross-tab race. */
export function withdrawDiscoveryCheckpointInTransaction(store:IDBObjectStore,owner:string,slot?:DiscoveryCheckpointSlot):void{
  if(owner===DISCOVERY_CHECKPOINT_FENCE)throw Error('Invalid discovery owner');
  const generation=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
  store.put({owner:DISCOVERY_CHECKPOINT_FENCE,generation});
  if(slot!==undefined)store.delete(discoveryCheckpointKey(owner,slot));
  else{store.delete(owner);store.delete(owner+'|selected');}
}
export const MAX_PER_INDEX = 4000;

export type IndexedPost<P> = { key: string; uid: string; model: string; id: string; at: number; vec: Float32Array; post: P };

export function openSemanticDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const db=req.result;
      if(!db.objectStoreNames.contains(STORE)){
        const s=db.createObjectStore(STORE,{keyPath:'key'});
        s.createIndex('index',['uid','model','at']);
      }
      if(!db.objectStoreNames.contains(DISCOVERY_CHECKPOINT_STORE))db.createObjectStore(DISCOVERY_CHECKPOINT_STORE,{keyPath:'owner'});
    };
    let blocked=false;
    req.onblocked=()=>{blocked=true;reject(Error('Semantic database upgrade blocked'));};
    req.onsuccess = () => {
      const db=req.result;db.onversionchange=()=>db.close();
      if(blocked)db.close();else resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

const keyOf = (uid: string, model: string, id: string) => `${uid}|${model}|${id}`;
const range = (uid: string, model: string) => IDBKeyRange.bound([uid, model, -Infinity], [uid, model, Infinity]);

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => T): Promise<T> {
  const db = await openSemanticDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const out = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally { db.close(); }
}

export const indexSupported = () => typeof indexedDB !== 'undefined';

/** Which of these post ids this index already holds. */
export async function indexed(uid: string, model: string, ids: string[]): Promise<Set<string>> {
  const have = new Set<string>();
  await run('readonly', s => { for (const id of ids) { const r = s.getKey(keyOf(uid, model, id)); r.onsuccess = () => { if (r.result !== undefined) have.add(id); }; } });
  return have;
}

/** The stored vectors of these posts, by post id (those not in the index are missing). */
export async function vectorsOf(uid: string, model: string, ids: string[]): Promise<Map<string, Float32Array>> {
  const out = new Map<string, Float32Array>();
  await run('readonly', s => { for (const id of ids) { const r = s.get(keyOf(uid, model, id)); r.onsuccess = () => { const v = r.result as IndexedPost<unknown> | undefined; if (v) out.set(id, v.vec); }; } });
  return out;
}

/** Only reuse a locally indexed vector if the exact embedding input agrees.
 * The same post ID after an edit is not evidence of the same meaning. */
export function vectorForText(entry: IndexedPost<FilterablePost> | undefined, text: string): Float32Array | undefined {
  if (!entry || !entry.post || !Array.isArray(entry.post.paragraphs)) return undefined;
  try {
    return postText(entry.post, 1500) === text && entry.vec instanceof Float32Array &&
      entry.vec.length > 0 && entry.vec.every(Number.isFinite) ? entry.vec : undefined;
  } catch { return undefined; }
}

export async function vectorsForText(uid: string, model: string, posts: readonly { n: number; id: string; text: string }[]): Promise<Map<number, Float32Array>> {
  const out = new Map<number, Float32Array>();
  await run('readonly', s => {
    for (const p of posts) {
      const r = s.get(keyOf(uid, model, p.id));
      r.onsuccess = () => {
        const v = vectorForText(r.result as IndexedPost<FilterablePost> | undefined, p.text);
        if (v) out.set(p.n, v);
      };
    }
  });
  return out;
}

/** Adds posts with their vectors, then trims the oldest past the cap. */
export async function addToIndex<P>(uid: string, model: string, items: { id: string; vec: Float32Array; post: P }[], isCurrent:()=>boolean=()=>true) {
  if (!items.length || !isCurrent()) return;
  const at = Date.now();
  await run('readwrite', s => {
    // Recheck after the asynchronous database open, before issuing writes.
    if(!isCurrent())return;
    items.forEach((it, i) => s.put({ key: keyOf(uid, model, it.id), uid, model, id: it.id, at: at + i, vec: it.vec, post: it.post } satisfies IndexedPost<P>));
    const count = s.index('index').count(range(uid, model));
    count.onsuccess = () => {
      let extra = count.result - MAX_PER_INDEX;
      if (extra <= 0) return;
      const cur = s.index('index').openCursor(range(uid, model));
      cur.onsuccess = () => { const c = cur.result; if (c && extra-- > 0) { c.delete(); c.continue(); } };
    };
  });
}

/** The posts nearest a search's vector, best first. */
export async function searchIndex<P>(uid: string, model: string, q: Float32Array, k: number, min: number): Promise<{ post: P; score: number }[]> {
  const all: IndexedPost<P>[] = [];
  await run('readonly', s => { const r = s.index('index').getAll(range(uid, model)); r.onsuccess = () => all.push(...(r.result as IndexedPost<P>[])); });
  return nearest(q, all, k, min).map(h => ({ post: h.item.post, score: h.score }));
}

/** How many posts this person's index holds for a model. */
export async function indexSize(uid: string, model: string): Promise<number> {
  let n = 0;
  await run('readonly', s => { const r = s.index('index').count(range(uid, model)); r.onsuccess = () => { n = r.result; }; });
  return n;
}

/** Empties this person's index, every model. */
export async function clearIndex(uid: string) {
  const db=await openSemanticDatabase();
  try{
    await new Promise<void>((resolve,reject)=>{
      const tx=db.transaction([STORE,DISCOVERY_CHECKPOINT_STORE],'readwrite');
      withdrawDiscoveryCheckpointInTransaction(tx.objectStore(DISCOVERY_CHECKPOINT_STORE),uid);
      const cur=tx.objectStore(STORE).index('index').openCursor(IDBKeyRange.bound([uid,'',-Infinity],[uid,'￿',Infinity]));
      cur.onsuccess=()=>{const c=cur.result;if(c){c.delete();c.continue();}};
      tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
    });
  }finally{db.close();}
}
