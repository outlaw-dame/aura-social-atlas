/** Internal planning boundary for the future followed-source discovery route.
 * Every input must be obtained within the same live ownerPersonalRead batch.
 * Never use cached following() output, client nominations or requested
 * (pending) relationships as current positive follow evidence. */
import {canonicalDiscoverySelection,discoverySelectionKey,type DiscoverySelection} from './ingestion-discovery-selection';
import {approvedDiscoverySelection,matchesCurrentDiscoverySelection,selectionRelay} from './ingestion-selection.server';
import {FEDIBUZZ_HOST,relayFromAcct,verifiedRelayAccountId} from './fedibuzz';
import {ingestionIndexEnabled,readIngestionIndex} from './ingestion-snapshot.server';
import {INGESTION_MAX_SUBSCRIPTIONS} from './ingestion-progress';
import {ingestionRotationHash} from './ingestion-spotlight';
import type {IngestionCandidate} from './ingestion-candidates';
type Source=Exclude<DiscoverySelection,{kind:'recent'}>;
export const FOLLOWED_WINDOW_SOURCES=3;
export const FOLLOWED_WINDOW_PAGE=20;
const MAX_TAGS=200,MAX_RELATIONS=INGESTION_MAX_SUBSCRIPTIONS;
const ID=/^[A-Za-z0-9_-]{1,64}$/;
const OWNER=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sourceOrder=(a:Source,b:Source)=>{const x=discoverySelectionKey(a),y=discoverySelectionKey(b);return x<y?-1:x>y?1:0;};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
type CurrentFollowEvidence={tags:unknown;tagsComplete:boolean;relayAccounts:unknown;relationships:unknown;relationsComplete:boolean};
type FollowedPlan={sources:Source[];limited:boolean};
type Member={candidate:IngestionCandidate;sources:Source[]};
export type FollowedIngestionWindow={members:Member[];knownSources:number;sampledSources:number;limited:boolean};
const same=(a:IngestionCandidate,b:IngestionCandidate)=>a.objectId===b.objectId&&a.statusId===b.statusId&&a.actorId===b.actorId&&a.handle.toLowerCase()===b.handle.toLowerCase();

/** Resolve only the intersection of exact operator-configured sources and
 * current viewer follows. A tag may be followed natively without its relay
 * being followed individually. Instances require exact native relay actor
 * identity and an affirmative, non-ambiguous relationship. */
export function planFollowedIngestionSources(subscriptions:ReadonlySet<string>,evidence:CurrentFollowEvidence):FollowedPlan{
  if(subscriptions.size>INGESTION_MAX_SUBSCRIPTIONS)return {sources:[],limited:true};
  const out=new Map<string,Source>();
  let limited=!evidence.tagsComplete||!evidence.relationsComplete;
  const add=(value:unknown)=>{
    const s=canonicalDiscoverySelection(value);
    if(!s||s.kind==='recent'){limited=true;return;}
    if(!approvedDiscoverySelection(s,subscriptions)){limited=true;return;}
    out.set(discoverySelectionKey(s),s);
  };
  if(Array.isArray(evidence.tags)&&evidence.tags.length<=MAX_TAGS){
    if(evidence.tags.length===MAX_TAGS)limited=true;
    for(const tag of evidence.tags){
      if(!record(tag)||typeof tag.name!=='string'||tag.name.length>201){limited=true;continue;}
      add({kind:'tag',tag:tag.name.replace(/^#/,'').normalize('NFC').toLowerCase()});
    }
  }else limited=true;
  if(Array.isArray(evidence.relayAccounts)&&evidence.relayAccounts.length<=MAX_RELATIONS&&Array.isArray(evidence.relationships)&&evidence.relationships.length<=MAX_RELATIONS){
    const accounts:{id:string;source:Source}[]=[],idCounts=new Map<string,number>(),sourceCounts=new Map<string,number>(),unsafe=new Set<string>();
    const relationCounts=new Map<string,number>(),relations=new Map<string,boolean>();
    for(const row of evidence.relayAccounts){
      if(!record(row)){limited=true;continue;}
      // Count every valid local ID, including malformed or unrelated rows.
      if(typeof row.id==='string'&&ID.test(row.id))idCounts.set(row.id,(idCounts.get(row.id)??0)+1);
      if(typeof row.acct!=='string'||row.acct.length>320){limited=true;continue;}
      const relay=relayFromAcct(row.acct);
      if(!relay||relay.kind!=='instance')continue;
      const source=canonicalDiscoverySelection({kind:'instance',host:relay.value});
      if(!source||source.kind!=='instance'||!approvedDiscoverySelection(source,subscriptions)){limited=true;continue;}
      const key=discoverySelectionKey(source),actor=selectionRelay(source)!;
      sourceCounts.set(key,(sourceCounts.get(key)??0)+1);
      const id=verifiedRelayAccountId(row,{key:source.host,acct:'instance-'+source.host+'@'+FEDIBUZZ_HOST,actor});
      if(!id){unsafe.add(key);limited=true;continue;}
      accounts.push({id,source});
    }
    for(const row of evidence.relationships){
      if(!record(row)||typeof row.id!=='string'||!ID.test(row.id)){limited=true;continue;}
      relationCounts.set(row.id,(relationCounts.get(row.id)??0)+1);
      if(typeof row.following!=='boolean'||['requested','blocking','muting','domain_blocking'].some(k=>row[k]!==undefined&&row[k]!==null&&typeof row[k]!=='boolean')){limited=true;continue;}
      if(row.following===true&&row.requested===true)limited=true;
      relations.set(row.id,row.following===true&&row.requested!==true&&row.blocking!==true&&row.muting!==true&&row.domain_blocking!==true);
    }
    for(const {id,source} of accounts){
      const key=discoverySelectionKey(source);
      if(unsafe.has(key)||idCounts.get(id)!==1||sourceCounts.get(key)!==1||relationCounts.get(id)!==1||!relations.has(id)){limited=true;continue;}
      if(relations.get(id)===true)out.set(key,source);
    }
  }else limited=true;
  return {sources:[...out.values()].sort(sourceOrder),limited};
}
/** At most three exact indexed pages, 20 rows each, then round-robin unique
 * candidates. One hot source cannot take every hydration slot if other
 * selected sources have distinct candidates. No native fetch, no fallback,
 * no global scan or per-owner persistent cursor. Caller must still hydrate
 * through the viewer and match current native source membership. */
export async function readFollowedIngestionWindow(config:string,subscriptions:ReadonlySet<string>,plan:FollowedPlan,owner:string,now:number,isCurrent:()=>boolean,deps={enabled:ingestionIndexEnabled,index:readIngestionIndex}):Promise<FollowedIngestionWindow|null>{
  if(!deps.enabled()||!isCurrent()||!/^[a-f0-9]{64}$/.test(config)||!OWNER.test(owner)||!Number.isSafeInteger(now)||now<0||!Array.isArray(plan.sources)||typeof plan.limited!=='boolean'||plan.sources.length>INGESTION_MAX_SUBSCRIPTIONS)return null;
  const canonical:Source[]=[];
  const keys=new Set<string>();
  for(const raw of plan.sources){
    const s=canonicalDiscoverySelection(raw);
    if(!s||s.kind==='recent'||!approvedDiscoverySelection(s,subscriptions))return null;
    const key=discoverySelectionKey(s);if(keys.has(key))return null;keys.add(key);canonical.push(s);
  }
  canonical.sort(sourceOrder);
  const slot=Math.floor(now/120_000),count=canonical.length,start=ingestionRotationHash(owner)+slot*FOLLOWED_WINDOW_SOURCES;
  const sources=Array.from({length:Math.min(count,FOLLOWED_WINDOW_SOURCES)},(_,i)=>canonical[(start+i)%count]!);
  const pages=await Promise.all(sources.map(async s=>{
    try{return await deps.index(config,{relay:selectionRelay(s)!,limit:FOLLOWED_WINDOW_PAGE});}catch{return null;}
  }));
  if(!isCurrent()||!deps.enabled()||pages.some(p=>!p))return null;
  const members=new Map<string,Member>(),conflicts=new Set<string>(),queues:IngestionCandidate[][]=[];
  let limited=plan.limited||sources.length<canonical.length;
  for(let i=0;i<pages.length;i++){
    const page=pages[i]!;
    if(page.candidates.length>FOLLOWED_WINDOW_PAGE)return null;
    limited=limited||page.limited;
    const s=sources[i];
    // Advance by one on each visit to this source, rather than aliasing
    // candidate rotation with the source-ring stride.
    const visit=count<=FOLLOWED_WINDOW_SOURCES?slot:Math.floor((start+i)/count);
    const at=page.candidates.length?(ingestionRotationHash(owner+'|'+discoverySelectionKey(s))+visit)%page.candidates.length:0;
    const queue=[...page.candidates.slice(at),...page.candidates.slice(0,at)];
    queues.push(queue);
    for(const c of queue){
      const old=members.get(c.objectId);
      if(old&&!same(old.candidate,c)){conflicts.add(c.objectId);continue;}
      if(!old)members.set(c.objectId,{candidate:c,sources:[s]});
      else if(!old.sources.some(x=>discoverySelectionKey(x)===discoverySelectionKey(s)))old.sources.push(s);
    }
  }
  const ordered:Member[]=[],seen=new Set<string>();
  for(let n=0;n<FOLLOWED_WINDOW_PAGE;n++)for(const q of queues){
    const c=q[n];if(!c||seen.has(c.objectId)||conflicts.has(c.objectId))continue;
    seen.add(c.objectId);ordered.push(members.get(c.objectId)!);
  }
  return {members:ordered,knownSources:canonical.length,sampledSources:sources.length,limited:limited||conflicts.size>0};
}
/** A current native row must match the exact selected membership(s) for its
 * identity, not merely some other followed source in the window. Hydration
 * must already have validated public visibility and author/local status ID. */
export function matchesFollowedIngestionMember(row:Record<string,unknown>,member:Member):boolean{
  return row.uri===member.candidate.objectId&&row.id===member.candidate.statusId&&member.sources.some(s=>matchesCurrentDiscoverySelection(row,s));
}
