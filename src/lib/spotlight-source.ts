import {canonicalDiscoverySelection,discoverySelectionKey,type DiscoverySelection} from './ingestion-discovery-selection';
/** Browser intent only: followed is not an individual configured relay. */
export type SpotlightSource=DiscoverySelection|{kind:'followed'};
export const spotlightSourceKey=(source:SpotlightSource)=>source.kind==='followed'?'followed':discoverySelectionKey(source);
export function canonicalSpotlightSource(raw:unknown,selected:boolean,followed:boolean):SpotlightSource|null{
  if(raw&&typeof raw==='object'&&!Array.isArray(raw)&&Object.keys(raw).length===1&&(raw as {kind?:unknown}).kind==='followed')return followed?{kind:'followed'}:null;
  const source=canonicalDiscoverySelection(raw);return source&&(source.kind==='recent'||selected)?source:null;
}
export function spotlightSourceIntent(source:SpotlightSource):{followed:true;selection?:never}|{selection:DiscoverySelection;followed?:never}{
  return source.kind==='followed'?{followed:true}:{selection:source};
}
