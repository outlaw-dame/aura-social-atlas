/** Synchronous owner-local retirement fence for live journal reads. Weakly
 * keyed by the existing QueryClient; no global owner or token registry.
 * Each owner has only an in-flight generation, removed on retirement. */
import type {QueryClient} from '@tanstack/react-query';
type Fence={retired:boolean};
const clients=new WeakMap<QueryClient,Map<string,Fence>>();
export function beginDiscoveryJournal(qc:QueryClient,owner:string):{current:()=>boolean;finish:()=>void}{
  let owners=clients.get(qc);
  if(!owners){owners=new Map();clients.set(qc,owners);}
  const old=owners.get(owner);if(old)old.retired=true;
  const entry:Fence={retired:false};owners.set(owner,entry);
  return {current:()=>!entry.retired&&owners!.get(owner)===entry,finish:()=>{
    entry.retired=true;if(owners!.get(owner)===entry)owners!.delete(owner);
  }};
}
export function retireDiscoveryJournal(qc:QueryClient,owner:string){
  const owners=clients.get(qc),entry=owners?.get(owner);
  if(entry)entry.retired=true;
  owners?.delete(owner);
}
