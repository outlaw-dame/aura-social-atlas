/** One active selected discovery surface per existing QueryClient. No extra
 * stream, persistent owner registry, cache scan or polling process. The
 * existing root live stream dispatches positive hints to one surface only. */
import type {QueryClient} from '@tanstack/react-query';
import type {DiscoveryStreamPosition} from '@/lib/ingestion-journal-client';
import {discoverySelectionKey,type DiscoverySelection} from '@/lib/ingestion-discovery-selection';
type Controller={receive:(revision:unknown,position?:DiscoveryStreamPosition)=>Promise<void>;stop:()=>void};
type Entry={owner:string;current:()=>boolean;controller:Controller};
const selected=new WeakMap<QueryClient,Entry>();
export function selectedDiscoveryQueryKey(owner:string|undefined,selection:DiscoverySelection,epoch:number|null){
  return ['spotlight-viewer',owner,'ingestion','selected',discoverySelectionKey(selection),epoch] as const;
}
export function registerSelectedDiscovery(qc:QueryClient,owner:string,current:()=>boolean,controller:Controller){
  selected.get(qc)?.controller.stop();
  const entry={owner,current,controller};selected.set(qc,entry);
  return ()=>{controller.stop();if(selected.get(qc)===entry)selected.delete(qc);};
}
export function receiveSelectedDiscovery(qc:QueryClient,owner:string,revision:unknown,position?:DiscoveryStreamPosition):boolean{
  const entry=selected.get(qc);
  if(!entry||entry.owner!==owner||!entry.current())return false;
  void entry.controller.receive(revision,position).catch(()=>undefined);
  return true;
}
