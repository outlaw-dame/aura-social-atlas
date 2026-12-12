/** Internal only. The catalog is identity lookup evidence, not follow
 * authority. Current relationship results are provisional until the exact
 * provider account identity has been confirmed. No public endpoint. */
import {canonicalDiscoverySelection,discoverySelectionKey,discoverySelectionRelay,type DiscoverySelection} from './ingestion-discovery-selection';
import {validateRelayCatalog,readIngestionRelayCatalog,ingestionRelayCatalogEnabled,type RelayCatalog} from './ingestion-snapshot.server';
import {planFollowedIngestionSources,FOLLOWED_WINDOW_SOURCES} from './ingestion-followed-window.server';
import {FEDIBUZZ_HOST,verifiedRelayAccountId,relayFromAcct,tagRelay} from './fedibuzz';
import {compileDiscoveryModeration,domainBlocked,type SpotlightModeration} from './spotlight-curation';
import {currentOwnerReadDispatch} from './owner-read-dispatch.server';
import type {DiscoveryOwnerPolicy} from './discovery-owner-policy.server';
import type {RelayIdentityObservation} from './ingestion-candidates';
import type {OwnerConnection} from './fedizen-owner-batch-witness.server';
type Topic=Exclude<DiscoverySelection,{kind:'recent'}>;
type Instance=Extract<Topic,{kind:'instance'}>;
type Answer={status:number;data:unknown[];next?:string};
type NativeRead=(path:string)=>Promise<Answer>;
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const ID=/^[A-Za-z0-9_-]{1,64}$/;
const PREFIX='https://'+FEDIBUZZ_HOST+'/instance/';
export const FOLLOW_RELATION_BATCH=40;
const relationFlags=['requested','blocking','muting','domain_blocking'] as const;
type Relation={id:string;positive:boolean};
type InstanceHint={selection:Instance;identity:RelayIdentityObservation};
export type FollowIntentHints={sources:Topic[];instances:InstanceHint[];tags:Topic[];limited:boolean;revision:string;expiresAt:number};
/** Reject incomplete, unexpected or ambiguous relationship response. An
 * explicit false is a valid negative; a missing boolean is not. */
export function exactCatalogRelationships(rows:unknown,ids:readonly string[]):Relation[]|null{
  if(!Array.isArray(ids)||ids.length<1||ids.length>FOLLOW_RELATION_BATCH||!ids.every(id=>typeof id==='string'&&ID.test(id))||new Set(ids).size!==ids.length||!Array.isArray(rows)||rows.length!==ids.length)return null;
  const remaining=new Set(ids),out:Relation[]=[];
  for(const row of rows){
    if(!record(row)||typeof row.id!=='string'||!remaining.delete(row.id)||typeof row.following!=='boolean'||
      relationFlags.some(k=>row[k]!==undefined&&row[k]!==null&&typeof row[k]!=='boolean'))return null;
    out.push({id:row.id,positive:row.following===true&&relationFlags.every(k=>row[k]!==true)});
  }
  return out;
}
const relationshipPath=(ids:readonly string[])=>'/api/v1/accounts/relationships?'+ids.map(id=>'id%5B%5D='+encodeURIComponent(id)).join('&');
const relationRead=async(read:NativeRead,ids:string[],current:()=>boolean):Promise<Relation[]|null>=>{
  if(!current())return null;
  try{const response=await read(relationshipPath(ids));return current()&&response.status===200?exactCatalogRelationships(response.data,ids):null;}catch{return null;}
};
/** One followed-tag list + <=4 relationship calls for 128 catalog IDs.
 * Read sequentially under the existing shared provider budget; fail closed
 * on a missing/denied batch rather than retry or fall back to stale state.
 * The result is deliberately named hints: instance identity is not yet
 * reverified and must never be passed to the verified planner as accounts. */
export async function collectFollowIntentHints(catalog:RelayCatalog,subscriptions:ReadonlySet<string>,read:NativeRead,isCurrent:()=>boolean,now=Date.now):Promise<FollowIntentHints|null>{
  const checked=validateRelayCatalog(catalog,subscriptions,now());
  if(!checked||!isCurrent())return null;
  const current=()=>isCurrent()&&checked.expiresAt>now();
  try{
    const tags=await read('/api/v1/followed_tags?limit=200');
    if(!current()||tags.status!==200||!Array.isArray(tags.data)||tags.data.length>200)return null;
    const plan=planFollowedIngestionSources(subscriptions,{tags:tags.data,tagsComplete:!tags.next,relayAccounts:[],relationships:[],relationsComplete:true});
    const instances=checked.relays.filter(r=>r.actor.startsWith(PREFIX)).map(identity=>({identity,selection:canonicalDiscoverySelection({kind:'instance',host:identity.actor.slice(PREFIX.length)})}));
    if(instances.some(x=>!x.selection||x.selection.kind!=='instance'))return null;
    const positives=new Set<string>();
    for(let at=0;at<instances.length;at+=FOLLOW_RELATION_BATCH){
      const ids=instances.slice(at,at+FOLLOW_RELATION_BATCH).map(x=>x.identity.nativeId);
      const rows=await relationRead(read,ids,current);if(!rows)return null;
      for(const row of rows)if(row.positive)positives.add(row.id);
    }
    const hints:InstanceHint[]=instances.filter(x=>positives.has(x.identity.nativeId)).map(x=>({identity:x.identity,selection:x.selection as Instance}));
    const tagSources=plan.sources.filter(s=>s.kind==='tag');
    const sources=[...tagSources,...hints.map(x=>x.selection)].sort((a,b)=>discoverySelectionKey(a)<discoverySelectionKey(b)?-1:discoverySelectionKey(a)>discoverySelectionKey(b)?1:0);
    const knownInstanceActors=new Set(instances.map(x=>x.identity.actor));
    const missingInstance=[...subscriptions].some(a=>a.startsWith(PREFIX)&&!knownInstanceActors.has(a));
    return current()?{sources,instances:hints,tags:tagSources,limited:plan.limited||missingInstance,revision:checked.revision,expiresAt:checked.expiresAt}:null;
  }catch{return null;}
}
/** Confirm only the scheduled <=3 sources. Fresh native lookup must match
 * BOTH canonical actor and the catalog ID, then recheck those relationships.
 * No account-wide scan or synthetic account representation. Existing lookup
 * allowlist supports a 64-character localpart; longer relay names remain
 * explicitly unavailable until a verified account-by-ID route is added. */
export async function confirmScheduledFollowSources(hints:FollowIntentHints,scheduled:readonly Topic[],read:NativeRead,isCurrent:()=>boolean,now=Date.now):Promise<{sources:Topic[];limited:boolean}|null>{
  const current=()=>isCurrent()&&Number.isSafeInteger(hints.expiresAt)&&hints.expiresAt>now();
  if(!current()||!Array.isArray(scheduled)||scheduled.length>FOLLOWED_WINDOW_SOURCES||hints.sources.length>128||hints.instances.length>128||hints.tags.length>128)return null;
  const known=new Set(hints.sources.map(discoverySelectionKey)),keys=new Set<string>();
  const tags=new Set(hints.tags.map(discoverySelectionKey)),instances=new Map(hints.instances.map(x=>[discoverySelectionKey(x.selection),x.identity]));
  // Snapshot and validate the entire scheduled intent before native work.
  // An asynchronous caller cannot mutate the admitted selection mid-read.
  const selected:Topic[]=[];
  for(const raw of scheduled){
    const source=canonicalDiscoverySelection(raw);if(!source||source.kind==='recent')return null;
    const key=discoverySelectionKey(source);
    if(keys.has(key)||!known.has(key))return null;keys.add(key);selected.push(source);
  }
  const verified: {source:Instance;id:string}[]=[],allowed:Topic[]=[];
  let limited=hints.limited;
  try{
    for(const source of selected){
      if(!current())return null;
      const key=discoverySelectionKey(source);
      if(source.kind==='tag'){if(!tags.has(key))return null;allowed.push(source);continue;}
      const identity=instances.get(key),actor=discoverySelectionRelay(source),local='instance-'+source.host;
      if(!identity||identity.actor!==actor||!ID.test(identity.nativeId))return null;
      if(local.length>64){limited=true;continue;}
      const acct=local+'@'+FEDIBUZZ_HOST;
      const answer=await read('/api/v1/accounts/lookup?acct='+encodeURIComponent(acct));
      if(!current()||answer.status===401||answer.status===403)return null;
      if(answer.status===404){limited=true;continue;}
      if(answer.status!==200)return null;
      const id=answer.data.length===1?verifiedRelayAccountId(answer.data[0],{key:source.host,acct,actor:identity.actor}):null;
      if(id!==identity.nativeId){limited=true;continue;}
      verified.push({source,id});
    }
    if(verified.length){
      const rows=await relationRead(read,verified.map(x=>x.id),current);if(!rows)return null;
      const positives=new Set(rows.filter(x=>x.positive).map(x=>x.id));
      for(const x of verified){if(positives.has(x.id))allowed.push(x.source);else limited=true;}
    }
    const admitted=new Set(allowed.map(discoverySelectionKey));
    return current()?{sources:selected.filter(x=>admitted.has(discoverySelectionKey(x))),limited}:null;
  }catch{return null;}
}
/** Shared relay-level policy boundary for scheduling and targeted redemption.
 * A relay's known native ID, handle, actor and instance origin all matter. */
export function followedRelayPolicy(moderation:SpotlightModeration){
  const policy=compileDiscoveryModeration(moderation);
  return (selection:Topic,identity?:RelayIdentityObservation):boolean=>{
    if(moderation.domainCoverage!=='complete')return false;
    const actor=discoverySelectionRelay(selection);
    const handle=selection.kind==='tag'?tagRelay(selection.tag)?.acct:'instance-'+selection.host+'@'+FEDIBUZZ_HOST;
    return !!actor&&!!handle&&!!relayFromAcct(handle)&&(!identity||identity.actor===actor)&&
      policy.allowsSources([{id:identity?.nativeId,handle,actorUrl:actor}],true)&&
      (selection.kind!=='instance'||!domainBlocked(selection.host,moderation.blockedDomains));
  };
}
/** Live adapter stays inside the existing original owner read dispatch.
 * The returned evidence and functions cannot be reused after the request
 * scope retires. No activation or caller-facing endpoint in this phase. */
export async function openFollowedSourceVerification(config:string,subscriptions:ReadonlySet<string>,grant:OwnerConnection,evidence:DiscoveryOwnerPolicy){
  const scope=currentOwnerReadDispatch();
  if(!scope?.active()||!ingestionRelayCatalogEnabled()||evidence.policy.domainCoverage!=='complete'||!evidence.isCurrent())return null;
  const {accountKey}=await import('./fedizen-rate-limit');
  if(await accountKey(grant.access_token)!==scope.account)return null;
  const current=()=>scope.active()&&currentOwnerReadDispatch()===scope&&ingestionRelayCatalogEnabled()&&evidence.isCurrent();
  if(!current())return null;
  const catalog=await readIngestionRelayCatalog(config,subscriptions);
  if(!catalog||!current())return null;
  const permits=followedRelayPolicy(evidence.policy);
  const allowedIdentity=(identity:RelayIdentityObservation)=>{
    const [kind,value]=identity.actor.slice(('https://'+FEDIBUZZ_HOST+'/').length).split('/');
    const selection=canonicalDiscoverySelection(kind==='tag'?{kind,tag:value}:{kind,host:value});
    return !!selection&&selection.kind!=='recent'&&permits(selection,identity);
  };
  const allowedCatalog={...catalog,relays:catalog.relays.filter(allowedIdentity)};
  const {fedizenGet}=await import('./fedizen.server');
  const read:NativeRead=path=>fedizenGet(grant.access_token,path,{freshProvider:true,background:true});
  const hints=await collectFollowIntentHints(allowedCatalog,subscriptions,read,current);
  if(!hints||!current())return null;
  // Capture all bounded catalog mappings, not merely the revision hash.
  // A same-revision change or natural expiry cannot inherit follow proof.
  // Catalog revision is rechecked against the live transactional head.
  // A missing, expired, changed or downgraded writer cannot carry the
  // previous proof into publication. This is a bounded DB read, not a
  // provider call or a cached positive authorization decision.
  const stillCurrent=async()=>{
    if(!current()||hints.expiresAt<=Date.now())return false;
    const latest=await readIngestionRelayCatalog(config,subscriptions);
    return !!latest&&sameFollowedCatalog(catalog,latest)&&latest.expiresAt>=hints.expiresAt&&latest.expiresAt>Date.now()&&current();
  };
  // Native hashtag follows also respect an explicit block of their relay.
  const deniedActors=new Set(catalog.relays.filter(x=>!allowedIdentity(x)).map(x=>x.actor));
  const allowedSources=hints.sources.filter(s=>{
    const actor=discoverySelectionRelay(s);if(!actor||deniedActors.has(actor))return false;
    return permits(s);
  });
  const allowedKeys=new Set(allowedSources.map(discoverySelectionKey));
  let used=false;
  // Expose only copied source intent and coverage, never the native IDs
  // or the proof object captured by the single-use confirmation closure.
  return {sources:allowedSources.map(s=>({...s})),limited:hints.limited||allowedSources.length!==hints.sources.length,revision:hints.revision,expiresAt:hints.expiresAt,stillCurrent,confirm:async(sources:readonly Topic[])=>{
    if(used||!current()||!Array.isArray(sources)||sources.length>FOLLOWED_WINDOW_SOURCES)return null;
    const selected:Topic[]=[];const seen=new Set<string>();
    for(const raw of sources){
      const source=canonicalDiscoverySelection(raw);if(!source||source.kind==='recent')return null;
      const key=discoverySelectionKey(source);if(!allowedKeys.has(key)||seen.has(key))return null;
      seen.add(key);selected.push(source);
    }
    used=true;
    if(!await stillCurrent())return null;
    return confirmScheduledFollowSources(hints,selected,read,current);
  }};
}

/** Verify only the original signed sources, no whole-catalog relationship
 * scan or hydration. All three source slots must have exact unambiguous
 * catalog identities; uncertain coverage resets. Tags use the current
 * native list; instances reuse the same exact actor/ID + relationship
 * confirmation as scheduling. Missing from a truncated tag list is
 * uncertain, never an explicit unfollow. */
export async function revalidateFollowedSources(catalog:RelayCatalog,subscriptions:ReadonlySet<string>,requested:readonly Topic[],moderation:SpotlightModeration,read:NativeRead,isCurrent:()=>boolean,now=Date.now):Promise<Topic[]|null>{
  const checked=validateRelayCatalog(catalog,subscriptions,now());
  if(!checked||!Array.isArray(requested)||!requested.length||requested.length>FOLLOWED_WINDOW_SOURCES||moderation.domainCoverage!=='complete'||!isCurrent())return null;
  const current=()=>isCurrent()&&checked.expiresAt>now();
  const byActor=new Map(checked.relays.map(r=>[r.actor,r]));
  const permits=followedRelayPolicy(moderation),seen=new Set<string>(),selected:Topic[]=[],instances:InstanceHint[]=[],wantedTags:Topic[]=[];
  // Validate all inputs before any provider work; retain no caller arrays.
  for(const raw of requested){
    const source=canonicalDiscoverySelection(raw);if(!source||source.kind==='recent')return null;
    const actor=discoverySelectionRelay(source),key=discoverySelectionKey(source);
    if(!actor||!subscriptions.has(actor)||seen.has(key))return null;
    seen.add(key);
    const identity=byActor.get(actor);
    if(!identity)return null;
    if(!permits(source,identity))continue;
    selected.push(source);
    if(source.kind==='tag')wantedTags.push(source);else instances.push({selection:source,identity});
  }
  try{
    const tags:Topic[]=[];
    if(wantedTags.length){
      if(!current())return null;
      const answer=await read('/api/v1/followed_tags?limit=200');
      if(!current()||answer.status!==200||!Array.isArray(answer.data)||answer.data.length>200)return null;
      const names=new Set<string>();
      for(const row of answer.data){
        if(!record(row)||typeof row.name!=='string'||!row.name.length||row.name.length>201)return null;
        names.add(row.name.replace(/^#/,'').normalize('NFC').toLowerCase());
      }
      for(const source of wantedTags){
        if(source.kind!=='tag')return null;
        if(names.has(source.tag))tags.push(source);
        else if(answer.next||answer.data.length===200)return null;
      }
    }
    const hints:FollowIntentHints={sources:[...tags,...instances.map(x=>x.selection)],instances,tags,limited:false,revision:checked.revision,expiresAt:checked.expiresAt};
    const allowed=await confirmScheduledFollowSources(hints,hints.sources,read,current,now);
    if(!allowed||!current())return null;
    const keys=new Set(allowed.sources.map(discoverySelectionKey));
    return selected.filter(s=>keys.has(discoverySelectionKey(s)));
  }catch{return null;}
}

/** Order-independent exact mapping comparison, including disappearance or addition. */
export function sameFollowedCatalog(before:RelayCatalog,after:RelayCatalog):boolean{
  if(before.revision!==after.revision||before.relays.length!==after.relays.length||before.relays.length>128)return false;
  const prior=new Map(before.relays.map(x=>[x.actor,x.nativeId]));
  return prior.size===before.relays.length&&new Set(after.relays.map(x=>x.actor)).size===after.relays.length&&after.relays.every(x=>prior.get(x.actor)===x.nativeId);
}
