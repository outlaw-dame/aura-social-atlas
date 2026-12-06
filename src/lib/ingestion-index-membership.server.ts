/** Internal, targeted membership evidence. Never a client endpoint or
 * permission to display a remote object. Call only with server-selected or
 * receipt-authenticated keys and an already authorized owner read. */
import {createHash} from 'node:crypto';
import {ingestionIndexJournalEnabled,validIngestionRelay,validateIngestionSnapshot} from './ingestion-snapshot.server';
import type {IngestionCandidate} from './ingestion-candidates';
const HASH=/^[a-f0-9]{64}$/;
const hash=(v:unknown):v is string=>typeof v==='string'&&HASH.test(v);
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export const MAX_INDEX_MEMBERSHIP_KEYS=3;
export type IndexedMembershipSelector={relay?:string;origin?:string};
export type IndexedMembership={identity:string;continuity:string;candidate:IngestionCandidate};
export type IndexedMembershipEvidence={revision:string;expiresAt:number;members:IndexedMembership[]};
export type ProvenIndexIdentity={identity:string;continuity:string};
export const indexedIdentity=(uri:string)=>createHash('sha256').update(uri,'utf8').digest('hex');
export function validIndexedKeys(keys:unknown):keys is string[]{
  return Array.isArray(keys)&&keys.length>=1&&keys.length<=MAX_INDEX_MEMBERSHIP_KEYS&&keys.every(hash)&&new Set(keys).size===keys.length;
}
export function validMembershipSelector(selector:unknown):selector is IndexedMembershipSelector{
  if(!record(selector)||Object.keys(selector).some(k=>k!=='relay'&&k!=='origin')||
    (selector.relay!==undefined&&selector.origin!==undefined))return false;
  return (selector.relay===undefined||validIngestionRelay(selector.relay))&&
    (selector.origin===undefined||(typeof selector.origin==='string'&&selector.origin.length<=253&&selector.origin.split('.').length>=2&&
      selector.origin.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))));
}
export function validateIndexedMembership(raw:unknown,keys:readonly string[],now=Date.now()):IndexedMembershipEvidence|null{
  if(!validIndexedKeys(keys)||!record(raw)||Object.keys(raw).length!==3||!hash(raw.revision)||
    typeof raw.expiresAt!=='number'||!Number.isSafeInteger(raw.expiresAt)||raw.expiresAt<=now||raw.expiresAt>now+305_000||
    !Array.isArray(raw.members)||raw.members.length>keys.length)return null;
  const remaining=new Set(keys),members:IndexedMembership[]=[];
  for(const m of raw.members){
    if(!record(m)||Object.keys(m).length!==3||!hash(m.identity)||!remaining.delete(m.identity)||!hash(m.continuity))return null;
    const candidate=validateIngestionSnapshot({candidates:[m.candidate],limited:false})?.candidates[0];
    if(!candidate||indexedIdentity(candidate.objectId)!==m.identity)return null;
    members.push({identity:m.identity,continuity:m.continuity,candidate});
  }
  return {revision:raw.revision,expiresAt:Math.min(raw.expiresAt,now+300_000),members};
}
/** A single bounded service-role RPC. No retries, unfiltered delta, provider
 * request or global/per-owner index scan. A wrong selector/config is reset. */
export async function readIndexedMembership(config:string,keys:readonly string[],selector:IndexedMembershipSelector={}):Promise<IndexedMembershipEvidence|null>{
  if(!ingestionIndexJournalEnabled()||!hash(config)||!validIndexedKeys(keys)||!validMembershipSelector(selector))return null;
  try{
    const {supabaseAdmin}=await import('@/integrations/supabase/client.server');
    const db=supabaseAdmin as unknown as {rpc(name:'atlas_ingestion_index_membership',args:{p_config:string;p_keys:readonly string[];p_relay:string|null;p_origin:string|null}):{abortSignal(signal:AbortSignal):PromiseLike<{data:unknown;error:unknown}>}};
    const {data,error}=await db.rpc('atlas_ingestion_index_membership',{p_config:config,p_keys:keys,p_relay:selector.relay??null,p_origin:selector.origin??null}).abortSignal(AbortSignal.timeout(2500));
    return error?null:validateIndexedMembership(data,keys);
  }catch{return null;}
}
export type IndexWithdrawalProjection={state:'reset'}|{state:'current';revision:string}|{state:'delta';previous:string;revision:string;withdraw:string[];survivors:ProvenIndexIdentity[];needsRead:true};
/** Project only proof-authenticated continuity pairs, no additions. A same
 * revision with natural expiry/missing membership must reset, not manufacture
 * a delta with a repeated predecessor. A changed generation never restores
 * an evicted/reinserted identity, even if its canonical URI is unchanged.
 * The caller must verify signature, expiry, current scope and grant first. */
export function projectIndexedWithdrawals(previous:string,proven:readonly ProvenIndexIdentity[],evidence:IndexedMembershipEvidence|null,now=Date.now()):IndexWithdrawalProjection{
  const reset:IndexWithdrawalProjection={state:'reset'};
  if(!hash(previous)||!Array.isArray(proven)||proven.length<1||proven.length>MAX_INDEX_MEMBERSHIP_KEYS||
    !proven.every(x=>record(x)&&Object.keys(x).length===2&&hash(x.identity)&&hash(x.continuity))||!validIndexedKeys(proven.map(x=>x.identity))||!evidence)return reset;
  const current=validateIndexedMembership(evidence,proven.map(x=>x.identity),now);
  if(!current)return reset;
  const byIdentity=new Map(current.members.map(x=>[x.identity,x.continuity]));
  const survivors=proven.filter(x=>byIdentity.get(x.identity)===x.continuity).map(x=>({...x}));
  const withdraw=proven.filter(x=>byIdentity.get(x.identity)!==x.continuity).map(x=>x.identity);
  if(current.revision===previous)return withdraw.length?reset:{state:'current',revision:previous};
  return {state:'delta',previous,revision:current.revision,withdraw,survivors,needsRead:true};
}
