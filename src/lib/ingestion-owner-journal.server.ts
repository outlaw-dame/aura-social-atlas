/** Authenticated, withdrawal-only journal projection. A signed receipt is
 * not authorization; current grant/session/policy checks remain mandatory.
 * No browser-provided candidate hashes or global additions are returned. */
import {createHmac,timingSafeEqual} from 'node:crypto';
import type {SpotlightModeration} from './spotlight-curation';
import {MAX_JOURNAL_STEPS,parseIngestionJournalStep} from './ingestion-journal.server';
import {projectIndexedWithdrawals,type IndexedMembershipEvidence,type ProvenIndexIdentity} from './ingestion-index-membership.server';
import {canonicalDiscoverySelection,discoverySelectionKey,type DiscoverySelection} from './ingestion-discovery-selection';
const HASH=/^[a-f0-9]{64}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hash=(v:unknown):v is string=>typeof v==='string'&&HASH.test(v);
const uuid=(v:unknown):v is string=>typeof v==='string'&&UUID.test(v);
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const validKey=(key:Uint8Array)=>key instanceof Uint8Array&&key.length===32;
export const OWNER_JOURNAL_RECEIPT_MS=120_000;
const MAX_RECEIPT_IDS=3,MAX_POLICY_ITEMS=8192,MAX_POLICY_CHARS=262144;
type RollingProof={v:1;scope:string;revision:string;identities:string[];expiresAt:number};
type IndexedProof=Omit<RollingProof,'v'>&{v:2;continuities:string[]};
type FollowedProof=Omit<IndexedProof,'v'>&{v:3;sourceSlots:number[]};
type Proof=RollingProof|IndexedProof|FollowedProof;
export type OwnerJournalMode='rolling'|'index-recent'|'index-selection'|'index-followed';
export type ProvenFollowedIdentity=ProvenIndexIdentity&{sourceSlot:number};
const validSourceSlot=(v:unknown):v is number=>typeof v==='number'&&Number.isInteger(v)&&v>=0&&v<128;
export type OwnerJournalResponse=
  |{state:'reset'}
  |{state:'current';revision:string}
  |{state:'delta';previous:string;revision:string;withdraw:string[];needsRead:true;receipt:string};
const mac=(key:Uint8Array,purpose:string,value:string)=>createHmac('sha256',key).update(purpose+'\0'+value,'utf8').digest('hex');
/** Bind to the exact current authenticated session, canonical OAuth grant,
 * ingestion config and complete server moderation policy, not a client hash. */
export function ownerJournalScope(key:Uint8Array,input:{owner:unknown;session:unknown;generation:unknown;grantHash:unknown;config:unknown;policy:SpotlightModeration;mode?:OwnerJournalMode;selection?:DiscoverySelection}):string|null{
  if(!validKey(key)||!uuid(input.owner)||!uuid(input.session)||!uuid(input.generation)||!hash(input.grantHash)||!hash(input.config)||input.policy?.domainCoverage!=='complete')return null;
  const policy=input.policy;
  const lists=[policy.blockedHandles,policy.mutedHandles,policy.blockedIds,policy.mutedIds,policy.blockedDomains];
  let chars=0;
  for(const list of lists){
    if(!Array.isArray(list)||list.length>MAX_POLICY_ITEMS)return null;
    for(const item of list){if(typeof item!=='string'||item.length>512)return null;chars+=item.length+1;if(chars>MAX_POLICY_CHARS)return null;}
  }
  const canonical=lists.map(list=>[...new Set(list)].sort());
  const mode=input.mode??'rolling';
  const base=[input.owner,input.session,input.generation,input.grantHash,input.config,canonical];
  if(mode==='index-selection'){
    const selected=canonicalDiscoverySelection(input.selection);
    if(!selected||selected.kind==='recent')return null;
    return mac(key,'atlas-owner-journal-scope-index-selection-v2',JSON.stringify([...base,discoverySelectionKey(selected)]));
  }
  if(mode==='index-followed')return input.selection===undefined?mac(key,'atlas-owner-journal-scope-index-followed-v3',JSON.stringify(base)):null;
  if((mode!=='rolling'&&mode!=='index-recent')||input.selection!==undefined)return null;
  return mac(key,mode==='rolling'?'atlas-owner-journal-scope-v1':'atlas-owner-journal-scope-index-recent-v2',JSON.stringify(base));
}
function validProof(value:unknown,now:number):value is Proof{
  return record(value)&&((value.v===1&&Object.keys(value).length===5&&!('continuities' in value))||
    (((value.v===2&&Object.keys(value).length===6&&!('sourceSlots' in value))||
      (value.v===3&&Object.keys(value).length===7&&Array.isArray(value.sourceSlots)&&Array.isArray(value.identities)&&value.sourceSlots.length===value.identities.length&&value.sourceSlots.length<=MAX_RECEIPT_IDS&&value.sourceSlots.every(validSourceSlot)))&&
      Array.isArray(value.identities)&&Array.isArray(value.continuities)&&value.continuities.length===value.identities.length&&value.continuities.length<=MAX_RECEIPT_IDS&&value.continuities.every(hash)))&&hash(value.scope)&&hash(value.revision)&&
    Array.isArray(value.identities)&&value.identities.length<=MAX_RECEIPT_IDS&&value.identities.every(hash)&&new Set(value.identities).size===value.identities.length&&
    typeof value.expiresAt==='number'&&Number.isSafeInteger(value.expiresAt)&&value.expiresAt>now&&value.expiresAt<=now+OWNER_JOURNAL_RECEIPT_MS;
}
function seal(key:Uint8Array,proof:Proof):string{
  const payload=Buffer.from(JSON.stringify(proof),'utf8').toString('base64url');
  return payload+'.'+mac(key,'atlas-owner-journal-receipt-v1',payload);
}
/** Internal issuer: callers pass ONLY hashes derived from verified native
 * public rows and exact committed rolling membership. Never a client list. */
export function mintOwnerJournalReceipt(key:Uint8Array,scope:string,revision:string,identities:readonly string[],expiresAt:number,now=Date.now()):string|null{
  if(!validKey(key)||!identities.length||identities.length>MAX_RECEIPT_IDS)return null;
  const proof:RollingProof={v:1,scope,revision,identities:[...identities],expiresAt};
  return validProof(proof,now)?seal(key,proof):null;
}
/** The compact aligned arrays fit the existing 1024-byte browser envelope.
 * Only server-selected, already authorized continuity pairs may be minted. */
export function mintIndexedOwnerJournalReceipt(key:Uint8Array,scope:string,revision:string,proven:readonly ProvenIndexIdentity[],expiresAt:number,now=Date.now()):string|null{
  if(!validKey(key)||!Array.isArray(proven)||!proven.length||proven.length>MAX_RECEIPT_IDS||
    !proven.every(p=>record(p)&&Object.keys(p).length===2&&hash(p.identity)&&hash(p.continuity)))return null;
  const proof:IndexedProof={v:2,scope,revision,identities:proven.map(p=>p.identity),continuities:proven.map(p=>p.continuity),expiresAt};
  if(!validProof(proof,now))return null;
  const sealed=seal(key,proof);return sealed.length<=1024?sealed:null;
}
/** Source slot is an index in the code-unit-sorted exact configured relay
 * set, bound by the config digest in the followed-only scope. Exactly one
 * verified contributing source per identity; no alternate on withdrawal. */
export function mintFollowedOwnerJournalReceipt(key:Uint8Array,scope:string,revision:string,proven:readonly ProvenFollowedIdentity[],expiresAt:number,now=Date.now()):string|null{
  if(!validKey(key)||!Array.isArray(proven)||!proven.length||proven.length>MAX_RECEIPT_IDS||!proven.every(p=>record(p)&&Object.keys(p).length===3&&hash(p.identity)&&hash(p.continuity)&&validSourceSlot(p.sourceSlot)))return null;
  const proof:FollowedProof={v:3,scope,revision,identities:proven.map(p=>p.identity),continuities:proven.map(p=>p.continuity),sourceSlots:proven.map(p=>p.sourceSlot),expiresAt};
  if(!validProof(proof,now))return null;
  const sealed=seal(key,proof);return sealed.length<=1024?sealed:null;
}
export function verifyOwnerJournalReceipt(key:Uint8Array,receipt:unknown,now=Date.now()):Proof|null{
  if(!validKey(key)||typeof receipt!=='string'||receipt.length>1024)return null;
  const m=/^([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(receipt);
  if(!m)return null;
  const [,payload,signature]=m;
  if(!timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(mac(key,'atlas-owner-journal-receipt-v1',payload),'hex')))return null;
  try{
    const bytes=Buffer.from(payload,'base64url');
    if(bytes.toString('base64url')!==payload)return null;
    const proof:unknown=JSON.parse(bytes.toString('utf8'));
    return validProof(proof,now)?proof:null;
  }catch{return null;}
}
/** Reconcile at most four exact journal probes. A gap, timeout, expired
 * receipt, scope change or ambiguous chain resets to a fresh authorized read.
 * No raw additions, no other identities, no receipt lifetime extension. */
export async function projectOwnerJournal(key:Uint8Array,receipt:string,scope:string,isCurrent:()=>boolean,read:(after:string)=>Promise<unknown>,now=Date.now):Promise<OwnerJournalResponse>{
  const reset:OwnerJournalResponse={state:'reset'};
  const proof=verifyOwnerJournalReceipt(key,receipt,now());
  if(!proof||proof.v!==1||proof.scope!==scope||!isCurrent())return reset;
  const current=()=>isCurrent()&&proof.expiresAt>now();
  const survivors=new Set(proof.identities),seen=new Set([proof.revision]);
  let cursor=proof.revision;
  try{
    for(let n=0;n<MAX_JOURNAL_STEPS;n++){
      if(!current())return reset;
      const step=parseIngestionJournalStep(await read(cursor),cursor);
      if(!current()||!step||step.state==='reset')return reset;
      if(step.state==='current'){
        if(cursor===proof.revision)return {state:'current',revision:cursor};
        const withdraw=proof.identities.filter(id=>!survivors.has(id));
        const next:RollingProof={...proof,revision:cursor,identities:proof.identities.filter(id=>survivors.has(id))};
        if(!validProof(next,now()))return reset;
        return {state:'delta',previous:proof.revision,revision:cursor,withdraw,needsRead:true,receipt:seal(key,next)};
      }
      if(step.state!=='delta'||seen.has(step.revision))return reset;
      for(const id of [...step.changes.change,...step.changes.remove])survivors.delete(id);
      cursor=step.revision;seen.add(cursor);
    }
  }catch{return reset;}
  return reset;
}

/** One targeted membership read; only signed identities may be queried.
 * The caller still enforces current owner/session/grant/moderation and the
 * exact index-recent scope. Raw candidates and continuity never leave this
 * projection except inside the signed opaque receipt. */
export async function projectIndexedOwnerJournal(key:Uint8Array,receipt:string,scope:string,isCurrent:()=>boolean,
  read:(keys:readonly string[])=>Promise<IndexedMembershipEvidence|null>,now=Date.now):Promise<OwnerJournalResponse>{
  const reset:OwnerJournalResponse={state:'reset'};
  const proof=verifyOwnerJournalReceipt(key,receipt,now());
  if(!proof||proof.v!==2||proof.scope!==scope||!proof.identities.length||!isCurrent())return reset;
  const current=()=>isCurrent()&&proof.expiresAt>now();
  try{
    const proven=proof.identities.map((identity,i)=>({identity,continuity:proof.continuities[i]!}));
    if(!current())return reset;
    const evidence=await read(proof.identities);
    if(!current())return reset;
    const projection=projectIndexedWithdrawals(proof.revision,proven,evidence,now());
    if(!evidence||evidence.expiresAt<proof.expiresAt)return reset;
    if(projection.state!=='delta')return projection;
    // Browser deltas preserve the original expiry. Reset if the new head
    // cannot cover it; never silently shorten/extend an opaque receipt.
    const next:IndexedProof={...proof,revision:projection.revision,
      identities:projection.survivors.map(p=>p.identity),continuities:projection.survivors.map(p=>p.continuity)};
    if(!current()||!validProof(next,now()))return reset;
    const sealed=seal(key,next);if(sealed.length>1024)return reset;
    return {state:'delta',previous:proof.revision,revision:projection.revision,withdraw:projection.withdraw,needsRead:true,receipt:sealed};
  }catch{return reset;}
}

/** Internal withdrawal projection for a followed-only proof. Current owner
 * grant, complete policy, matching config and exact signed source slots are
 * mandatory at the caller. The revalidator must read current native follow
 * intent and exact account identity, not the durable catalog alone. Its
 * answer is an exact subset (explicit unfollow may subtract); an unavailable
 * or ambiguous answer resets. The index read resolves each slot from the
 * same canonical configured set, never a browser nomination. */
export async function projectFollowedOwnerJournal(key:Uint8Array,receipt:string,scope:string,isCurrent:()=>boolean,
  confirm:(slots:readonly number[])=>Promise<readonly number[]|null>,
  read:(slot:number,keys:readonly string[])=>Promise<IndexedMembershipEvidence|null>,now=Date.now):Promise<OwnerJournalResponse>{
  const reset:OwnerJournalResponse={state:'reset'};
  const proof=verifyOwnerJournalReceipt(key,receipt,now());
  if(!proof||proof.v!==3||proof.scope!==scope||!proof.identities.length||!isCurrent())return reset;
  const current=()=>isCurrent()&&proof.expiresAt>now();
  const groups=new Map<number,ProvenIndexIdentity[]>();
  for(let i=0;i<proof.identities.length;i++){
    const slot=proof.sourceSlots[i]!,group=groups.get(slot)??[];
    group.push({identity:proof.identities[i]!,continuity:proof.continuities[i]!});groups.set(slot,group);
  }
  try{
    const allowed=await confirm([...groups.keys()]);
    if(!current()||!Array.isArray(allowed)||allowed.length>groups.size||new Set(allowed).size!==allowed.length||!allowed.every(slot=>validSourceSlot(slot)&&groups.has(slot)))return reset;
    const confirmed=new Set(allowed);
    // Without any current source, no membership query or synthetic revision.
    if(!confirmed.size)return reset;
    const survivors=new Set<string>();
    let revision:string|undefined;
    for(const [slot,proven] of groups){
      if(!confirmed.has(slot))continue;
      if(!current())return reset;
      const evidence=await read(slot,proven.map(p=>p.identity));
      if(!current()||!evidence||evidence.expiresAt<proof.expiresAt)return reset;
      const projection=projectIndexedWithdrawals(proof.revision,proven,evidence,now());
      if(projection.state==='reset'||(revision!==undefined&&revision!==projection.revision))return reset;
      revision=projection.revision;
      for(const p of projection.state==='current'?proven:projection.survivors)survivors.add(p.identity);
    }
    if(!current()||!revision)return reset;
    const withdraw=proof.identities.filter(id=>!survivors.has(id));
    if(revision===proof.revision)return withdraw.length?reset:{state:'current',revision};
    const kept=proof.identities.flatMap((identity,i)=>survivors.has(identity)?[{identity,continuity:proof.continuities[i]!,sourceSlot:proof.sourceSlots[i]!}]:[]);
    // An empty next proof is not useful for further redemption. Reset and
    // let the existing caller withdraw the whole prior result.
    if(!kept.length)return reset;
    const sealed=mintFollowedOwnerJournalReceipt(key,scope,revision,kept,proof.expiresAt,now());
    return sealed&&current()?{state:'delta',previous:proof.revision,revision,withdraw,needsRead:true,receipt:sealed}:reset;
  }catch{return reset;}
}
