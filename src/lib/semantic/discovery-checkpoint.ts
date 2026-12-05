const HASH=/^[a-f0-9]{64}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_IDS=240,MAX_OFFSET=512,MAX_AGE=5*60_000;
export type DiscoveryCheckpoint={
  owner:string;scope:string;revision:string;hub:string;offset:string;
  identities:string[];needsRead:boolean;expiresAt:number;
};
export type DiscoveryDelta={previous:string;revision:string;add:string[];change:string[];remove:string[]};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const hashes=(v:unknown,limit:number):v is string[]=>Array.isArray(v)&&v.length<=limit&&v.every(x=>typeof x==='string'&&HASH.test(x))&&new Set(v).size===v.length;
const offsetValid=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=MAX_OFFSET&&!/[\s\u0000-\u001f\u007f]/u.test(v);
export type DiscoveryStreamPosition={hub:string;offset:string};
export function validDiscoveryPosition(v:unknown):v is DiscoveryStreamPosition{
  return record(v)&&Object.keys(v).length===2&&typeof v.hub==='string'&&UUID.test(v.hub)&&offsetValid(v.offset);
}
/** Scope is an opaque exact grant+policy revision digest supplied by the
 * authorized caller. This metadata contains NO post bodies or verdicts. */
export function validDiscoveryCheckpoint(v:unknown,now=Date.now()):v is DiscoveryCheckpoint{
  return record(v)&&Object.keys(v).length===8&&typeof v.owner==='string'&&UUID.test(v.owner)&&
    typeof v.scope==='string'&&HASH.test(v.scope)&&typeof v.revision==='string'&&HASH.test(v.revision)&&
    typeof v.hub==='string'&&UUID.test(v.hub)&&offsetValid(v.offset)&&hashes(v.identities,MAX_IDS)&&
    typeof v.needsRead==='boolean'&&typeof v.expiresAt==='number'&&Number.isFinite(v.expiresAt)&&
    v.expiresAt>now&&v.expiresAt<=now+MAX_AGE;
}
export function validDiscoveryDelta(v:unknown):v is DiscoveryDelta{
  if(!record(v)||Object.keys(v).length!==5||typeof v.previous!=='string'||!HASH.test(v.previous)||typeof v.revision!=='string'||!HASH.test(v.revision)||v.revision===v.previous||
    !hashes(v.add,MAX_IDS)||!hashes(v.change,MAX_IDS)||!hashes(v.remove,MAX_IDS))return false;
  const all=[...v.add,...v.change,...v.remove];return all.length<=480&&new Set(all).size===all.length;
}
/** Deltas only withdraw previously known identities. Additions never become
 * eligible locally without a fresh viewer-authorized read. A missing
 * predecessor or expired checkpoint must reset rather than skip a gap. */
export function applyDiscoveryDelta(prior:DiscoveryCheckpoint,delta:DiscoveryDelta,hub:string,offset:string,now=Date.now()):DiscoveryCheckpoint|null{
  if(!validDiscoveryCheckpoint(prior,now)||!validDiscoveryDelta(delta)||prior.revision!==delta.previous||prior.hub!==hub||!offsetValid(offset))return null;
  const withdrawn=new Set([...delta.remove,...delta.change]);
  return {...prior,revision:delta.revision,offset,identities:prior.identities.filter(id=>!withdrawn.has(id)),
    needsRead:prior.needsRead||delta.add.length>0||delta.change.length>0};
}
/** CAS comparison also fences same-owner reconsent and rotated stream IDs.
 * Offsets are opaque: compare exact expected values, never lexical order. */
export function sameDiscoveryCheckpoint(a:DiscoveryCheckpoint|null,b:DiscoveryCheckpoint|null):boolean{
  if(!a||!b)return a===b;
  return a.owner===b.owner&&a.scope===b.scope&&a.hub===b.hub&&a.offset===b.offset&&a.revision===b.revision&&
    a.expiresAt===b.expiresAt&&a.needsRead===b.needsRead&&a.identities.length===b.identities.length&&a.identities.every((v,i)=>v===b.identities[i]);
}
