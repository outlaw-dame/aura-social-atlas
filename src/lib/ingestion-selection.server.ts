import {ingestionIndexEnabled,readIngestionIndex,readIngestionSnapshot,validIngestionRelay} from './ingestion-snapshot.server';
import {tagRelay,FEDIBUZZ_HOST} from './fedibuzz';
import type {IngestionCandidate} from './ingestion-candidates';
import type {DiscoverySelection} from './ingestion-discovery-selection';
export type {DiscoverySelection} from './ingestion-discovery-selection';
type IndexPage=Awaited<ReturnType<typeof readIngestionIndex>>;
type SelectionResult={candidates:IngestionCandidate[];limited:boolean};
const PAGE=40;
export function selectionRelay(selection:DiscoverySelection):string|null{
  if(selection.kind==='recent')return null;
  if(selection.kind==='tag')return tagRelay(selection.tag)?.actor??null;
  const actor='https://'+FEDIBUZZ_HOST+'/instance/'+selection.host;
  return validIngestionRelay(actor)?actor:null;
}
/** Read no more than two index pages per request, preserving exact source
 * membership. Snapshot fallback is only for the pre-index recent mode, never
 * for an unavailable index or a topic whose membership is unknown. */
export async function selectIngestionCandidates(
  config:string,subscriptions:ReadonlySet<string>,selection:DiscoverySelection,
  deps={enabled:ingestionIndexEnabled,index:readIngestionIndex,snapshot:readIngestionSnapshot},
):Promise<SelectionResult|null>{
  const relay=selectionRelay(selection);
  if(selection.kind!=='recent'&&(!relay||!subscriptions.has(relay)))return {candidates:[],limited:true};
  if(!deps.enabled())return selection.kind==='recent'?deps.snapshot(config):null;
  const first=await deps.index(config,{...(relay?{relay}:{}),limit:PAGE});
  if(!first)return null;
  const second:IndexPage=first.next?await deps.index(config,{...(relay?{relay}:{}),limit:PAGE,before:first.next}):null;
  const all=[...first.candidates,...(second?.candidates??[])];
  // Mutable keyset traversal can repeat an identity across pages. Exact
  // duplicate evidence is merged; conflicting identity is never selected.
  const byId=new Map<string,IngestionCandidate>(),conflicts=new Set<string>();
  for(const c of all){
    const old=byId.get(c.objectId);
    if(old&&(old.actorId!==c.actorId||old.statusId!==c.statusId||old.handle!==c.handle))conflicts.add(c.objectId);
    else if(!old)byId.set(c.objectId,c);
  }
  return {candidates:[...byId.values()].filter(c=>!conflicts.has(c.objectId)),limited:!!(first.next&&(!second||second.next))||conflicts.size>0};
}
/** Exact native current tag/origin is required after viewer hydration.
 * Relay membership alone cannot establish that an edited post still matches. */
export function matchesCurrentDiscoverySelection(row:Record<string,unknown>,selection:DiscoverySelection):boolean{
  if(selection.kind==='recent')return true;
  if(selection.kind==='tag'){
    const wanted=selection.tag.normalize('NFC').toLowerCase();
    return Array.isArray(row.tags)&&row.tags.some(t=>t&&typeof t==='object'&&typeof t.name==='string'&&t.name.normalize('NFC').toLowerCase()===wanted);
  }
  try{return typeof row.uri==='string'&&new URL(row.uri).hostname===selection.host;}catch{return false;}
}

/** Explicit public browsing of an approved source is not a viewer follow. */
export function approvedDiscoverySelection(selection:DiscoverySelection,subscriptions:ReadonlySet<string>):boolean{
  if(selection.kind==='recent')return true;
  const relay=selectionRelay(selection);return !!relay&&subscriptions.has(relay);
}
