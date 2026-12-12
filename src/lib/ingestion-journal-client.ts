/** Browser-only validation of the authenticated journal response.
 * A receipt is opaque to the client: never decode it as authorization.
 * The projection is subtractive and never extends the prior read's age. */
import type {IngestionSpotlightResult,IngestionJournalReceipt} from './ingestion-spotlight';
import type {DiscoveryCheckpoint,DiscoveryDelta} from './semantic/discovery-checkpoint';
import {applyDiscoveryDelta,validDiscoveryCheckpoint,validDiscoveryPosition,type DiscoveryStreamPosition} from './semantic/discovery-checkpoint';
export {validDiscoveryPosition,type DiscoveryStreamPosition} from './semantic/discovery-checkpoint';

const HASH=/^[a-f0-9]{64}$/;
const hash=(v:unknown):v is string=>typeof v==='string'&&HASH.test(v);
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const receipt=(v:unknown):v is string=>typeof v==='string'&&v.length<=1024&&/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(v);
export function validJournalReceipt(v:unknown,now=Date.now()):v is IngestionJournalReceipt{
  return record(v)&&Object.keys(v).length===4&&hash(v.scope)&&hash(v.revision)&&receipt(v.receipt)&&
    typeof v.expiresAt==='number'&&Number.isSafeInteger(v.expiresAt)&&v.expiresAt>now&&v.expiresAt<=now+120_000;
}
/** Known identity set from the exact in-memory server result, not a browser
 * request parameter. Reject ambiguous or malformed metadata. */
export function journalIdentities(result:IngestionSpotlightResult):Set<string>|null{
  if(result.moderation!==true||!Array.isArray(result.items)||result.items.length>40)return null;
  const ids=new Set<string>();
  for(const e of result.items){
    if(!e||typeof e!=='object'||!e.item||!e.subject)return null;
    if(e.identityHash!==undefined){if(!hash(e.identityHash))return null;ids.add(e.identityHash);}
  }
  return ids.size<=3?ids:null;
}
/** Browser-only bound on a projected response. Never alter the signed
 * receipt, serialize the bound, or allow a later replacement to renew it. */
const retainedDeadlines=new WeakMap<IngestionSpotlightResult,number>();
export function journalDisplayDeadline(result:IngestionSpotlightResult):number{
  return Math.min(result.sync?.expiresAt??Infinity,retainedDeadlines.get(result)??Infinity);
}
export type JournalProjection=
  |{state:'reset'}
  |{state:'current'}
  |{state:'delta';result:IngestionSpotlightResult;delta:DiscoveryDelta};
export function projectBrowserJournal(prior:IngestionSpotlightResult,answer:unknown,now=Date.now()):JournalProjection{
  const reset:JournalProjection={state:'reset'};
  const sync=prior.sync,known=journalIdentities(prior);
  if(!validJournalReceipt(sync,now)||now>=journalDisplayDeadline(prior)||!known||!record(answer))return reset;
  if(answer.state==='current'&&Object.keys(answer).length===2&&answer.revision===sync.revision)return {state:'current'};
  if(answer.state!=='delta'||Object.keys(answer).length!==6||answer.previous!==sync.revision||!hash(answer.revision)||answer.revision===sync.revision||
    answer.needsRead!==true||!receipt(answer.receipt)||answer.receipt===sync.receipt||!Array.isArray(answer.withdraw)||answer.withdraw.length>3||
    !answer.withdraw.every(id=>hash(id)&&known.has(id))||new Set(answer.withdraw).size!==answer.withdraw.length)return reset;
  const removed=new Set<string>(answer.withdraw);
  // Unbound index-only entries are not covered by a rolling-snapshot receipt.
  // On a change, conservatively withdraw them too, never promote replacements.
  const items=prior.items.filter(e=>e.identityHash!==undefined&&!removed.has(e.identityHash));
  const delta:DiscoveryDelta={previous:sync.revision,revision:answer.revision,add:[],change:[],remove:[...removed]};
  const result:IngestionSpotlightResult={...prior,items,coverageLimited:true,sync:{...sync,revision:answer.revision,receipt:answer.receipt}};
  const bound=retainedDeadlines.get(prior);if(bound!==undefined)retainedDeadlines.set(result,bound);
  return {state:'delta',delta,result};
}
/** A persisted checkpoint can be narrower than the server receipt (device
 * filters). Never seed from this projection, never add identities, never
 * move a cursor between hub IDs. The caller applies an atomic IDB CAS. */
export function advanceJournalCheckpoint(prior:DiscoveryCheckpoint,scope:IngestionJournalReceipt,known:ReadonlySet<string>,projection:Extract<JournalProjection,{state:'delta'}>,position:DiscoveryStreamPosition,now=Date.now()):DiscoveryCheckpoint|null{
  if(!validDiscoveryCheckpoint(prior,now)||!validJournalReceipt(scope,now)||!validDiscoveryPosition(position)||
    prior.scope!==scope.scope||prior.revision!==scope.revision||prior.identities.some(id=>!known.has(id))||prior.expiresAt>scope.expiresAt)return null;
  const next=applyDiscoveryDelta(prior,projection.delta,position.hub,position.offset,now);
  return next?{...next,needsRead:true}:null;
}

/** A new-only replacement is not a journal delta and cannot renew the old
 * window. Do not accept a different scope/revision, reused identity, or
 * unbound card. This validates transport shape, not device moderation. */
export function projectFollowedIncrement(prior:IngestionSpotlightResult,answer:unknown,hint:string,now=Date.now()):IngestionSpotlightResult|null{
  const old=prior.sync,known=journalIdentities(prior);
  if(!validJournalReceipt(old,now)||now>=journalDisplayDeadline(prior)||!known?.size||!hash(hint)||hint===old.revision||!record(answer)||
    answer.moderation!==true||answer.sourceUnavailable===true||answer.coverageLimited!==true||
    !Array.isArray(answer.items)||!answer.items.length||answer.items.length>40||!validJournalReceipt(answer.sync,now)||
    answer.sync.scope!==old.scope||answer.sync.revision!==hint||answer.sync.receipt===old.receipt)return null;
  const result=answer as unknown as IngestionSpotlightResult;
  const ids=journalIdentities(result),cards=new Set<string>(),subjects=new Set<string>();
  if(!ids?.size||[...ids].some(id=>known.has(id)))return null;
  for(const entry of result.items){
    if(!entry.identityHash||!record(entry.item)||!record(entry.subject)||typeof entry.item.id!=='string'||!entry.item.id||
      typeof entry.subject.id!=='string'||!entry.subject.id||cards.has(entry.item.id)||subjects.has(entry.subject.id))return null;
    cards.add(entry.item.id);subjects.add(entry.subject.id);
  }
  const projected={...result};
  retainedDeadlines.set(projected,Math.min(journalDisplayDeadline(prior),answer.sync.expiresAt));
  return projected;
}
