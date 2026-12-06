/** Internal planning boundary for the future followed-source discovery route.
 * Every input must be obtained within the same live ownerPersonalRead batch.
 * Never use cached following() output, client nominations or requested
 * (pending) relationships as current positive follow evidence. */
import {canonicalDiscoverySelection,discoverySelectionKey,type DiscoverySelection} from './ingestion-discovery-selection';
import {approvedDiscoverySelection,matchesCurrentDiscoverySelection,selectionRelay} from './ingestion-selection.server';
import {FEDIBUZZ_HOST,relayFromAcct,verifiedRelayAccountId} from './fedibuzz';
import {ingestionIndexEnabled,readIngestionIndex} from './ingestion-snapshot.server';
import {INGESTION_MAX_SUBSCRIPTIONS} from './ingestion-progress';
import {rotateIngestionHints} from './ingestion-spotlight';
import type {IngestionCandidate} from './ingestion-candidates';
type Source=Exclude<DiscoverySelection,{kind:'recent'}>;
export const FOLLOWED_WINDOW_SOURCES=3;
export const FOLLOWED_WINDOW_PAGE=20;
const MAX_TAGS=200,MAX_RELATIONS=INGESTION_MAX_SUBSCRIPTIONS;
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
    const accounts=new Map<string,Source>(),ambiguous=new Set<string>(),relations=new Map<string,boolean>(),relationDuplicates=new Set<string>();
    for(const row of evidence.relayAccounts){
      if(!record(row)||typeof row.acct!=='string'){limited=true;continue;}
      const relay=relayFromAcct(row.acct);
      if(!relay||relay.kind!=='instance')continue;
      const s=canonicalDiscoverySelection({kind:'instance',host:relay.value});
      if(!s||s.kind!=='instance'||!approvedDiscoverySelection(s,subscriptions)){limited=true;continue;}
      const actor=selectionRelay(s)!;
      const id=verifiedRelayAccountId(row,{key:s.host,acct:'instance-'+s.host+'@'+FEDIBUZZ_HOST,actor});
      if(!id){limited=true;continue;}
      if(accounts.has(id)){ambiguous.add(id);limited=true;}
      else accounts.set(id,s);
    }
    for(const row of evidence.relationships){
      if(!record(row)||typeof row.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(row.id)||typeof row.following!=='boolean'){limited=true;continue;}
      if(relations.has(row.id)){relationDuplicates.add(row.id);limited=true;}
      else relations.set(row.id,row.following===true);
    }
    // Conflicting native IDs for one source are also ambiguous, not two
    // independent proofs. Detect them even when only one is followed.
    const sourceCounts=new Map<string,number>();
    for(const s of accounts.values())sourceCounts.set(discoverySelectionKey(s),(sourceCounts.get(discoverySelectionKey(s))??0)+1);
    for(const [id,s] of accounts){
      if(ambiguous.has(id)||relationDuplicates.has(id)||sourceCounts.get(discoverySelectionKey(s))!==1||!relations.has(id)){limited=true;continue;}
      if(relations.get(id)===true)out.set(discoverySelectionKey(s),s);
    }
  }else limited=true;
  return {sources:[...out.values()].sort((a,b)=>discoverySelectionKey(a).localeCompare(discoverySelectionKey(b),'en')),limited};
}
/** At most three exact indexed pages, 20 rows each, then round-robin unique
 * candidates. One hot source cannot take every hydration slot if other
 * selected sources have distinct candidates. No native fetch, no fallback,
 * no global scan or per-owner persistent cursor. Caller must still hydrate
 * through the viewer and match current native source membership. */
export async function readFollowedIngestionWindow(config:string,subscriptions:ReadonlySet<string>,plan:FollowedPlan,owner:string,now:number,isCurrent:()=>boolean,deps={enabled:ingestionIndexEnabled,index:readIngestionIndex}):Promise<FollowedIngestionWindow|null>{
  if(!deps.enabled()||!isCurrent()||!/^[a-f0-9]{64}$/.test(config)||!Number.isSafeInteger(now)||now<0||plan.sources.length>INGESTION_MAX_SUBSCRIPTIONS)return null;
  const canonical:Source[]=[];
  const keys=new Set<string>();
  for(const raw of plan.sources){
    const s=canonicalDiscoverySelection(raw);
    if(!s||s.kind==='recent'||!approvedDiscoverySelection(s,subscriptions))return null;
    const key=discoverySelectionKey(s);if(keys.has(key))return null;keys.add(key);canonical.push(s);
  }
  canonical.sort((a,b)=>discoverySelectionKey(a).localeCompare(discoverySelectionKey(b),'en'));
  const sources=rotateIngestionHints(canonical,owner,now).slice(0,FOLLOWED_WINDOW_SOURCES);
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
    const s=sources[i],queue=rotateIngestionHints(page.candidates,owner,now);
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
