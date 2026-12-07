/** Internal canonical configuration-relative source mapping. A signed slot
 * never changes meaning when the operator changes or reorders subscriptions.
 * The exact digest is independently recomputed using the existing namespace
 * contract. No request-provided URLs or slot nomination. */
import {ingestionConfigDigest,validIngestionRelay} from './ingestion-snapshot.server';
import {canonicalDiscoverySelection,discoverySelectionRelay,type DiscoverySelection} from './ingestion-discovery-selection';
import {FEDIBUZZ_HOST} from './fedibuzz';
import {INGESTION_MAX_SUBSCRIPTIONS} from './ingestion-progress';
type Topic=Exclude<DiscoverySelection,{kind:'recent'}>;
type Config=Parameters<typeof ingestionConfigDigest>[0];
type SlotEntry={slot:number;actor:string;selection:Topic};
const prefix='https://'+FEDIBUZZ_HOST+'/';
/** Copy config once before digest await. Never use a mutable subscription
 * set afterward; resolve only within the exact validated snapshot. */
export async function followedSourceSlots(config:Config,expectedDigest:string):Promise<{slotFor:(selection:unknown)=>number|null;resolve:(slot:unknown)=>SlotEntry|null}|null>{
  if(!/^[a-f0-9]{64}$/.test(expectedDigest)||config.subscriptions.size<1||config.subscriptions.size>INGESTION_MAX_SUBSCRIPTIONS)return null;
  try{
    const actors=[...config.subscriptions].sort();
    if(actors.length!==config.subscriptions.size||actors.some(actor=>!validIngestionRelay(actor)))return null;
    const snapshot={owner:config.owner,handle:config.handle,subscriptions:new Set(actors)};
    if(await ingestionConfigDigest(snapshot)!==expectedDigest)return null;
    const entries:SlotEntry[]=[];
    for(const [slot,actor] of actors.entries()){
      const [kind,value]=actor.slice(prefix.length).split('/');
      const selection=canonicalDiscoverySelection(kind==='tag'?{kind,tag:value}:{kind,host:value});
      if(!selection||selection.kind==='recent'||discoverySelectionRelay(selection)!==actor)return null;
      entries.push({slot,actor,selection});
    }
    const byActor=new Map(entries.map(e=>[e.actor,e.slot]));
    return {
      slotFor(raw){const selection=canonicalDiscoverySelection(raw);if(!selection||selection.kind==='recent')return null;const actor=discoverySelectionRelay(selection);return actor===null?null:byActor.get(actor)??null;},
      resolve(slot){if(typeof slot!=='number'||!Number.isInteger(slot)||slot<0||slot>=entries.length)return null;const entry=entries[slot]!;return {...entry,selection:{...entry.selection}};},
    };
  }catch{return null;}
}
