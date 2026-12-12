/** Synchronous owner-local retirement fence for live journal reads. Weakly
 * keyed by the existing QueryClient; no global owner or token registry.
 * Each owner has only an in-flight generation, removed on retirement. */
import type {QueryClient} from '@tanstack/react-query';
import {validDiscoveryPosition,type DiscoveryStreamPosition} from '@/lib/semantic/discovery-checkpoint';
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
  clearDiscoveryPosition(qc,owner);
}

/** One ephemeral position per QueryClient; never restore from sessionStorage.
 * The object reference is a fence, not an authorization verdict. */
export type ObservedDiscoveryPosition={owner:string;revision:string;position:DiscoveryStreamPosition};
const positions=new WeakMap<QueryClient,ObservedDiscoveryPosition>();
export function observeDiscoveryPosition(qc:QueryClient,owner:string,revision:unknown,position:unknown){
  if(typeof revision!=='string'||!/^[a-f0-9]{64}$/.test(revision)||!validDiscoveryPosition(position)){
    clearDiscoveryPosition(qc,owner);return;
  }
  const old=positions.get(qc);
  if(old?.owner===owner&&old.revision===revision&&old.position.hub===position.hub&&old.position.offset===position.offset)return;
  positions.set(qc,{owner,revision,position:{...position}});
}
export function observedDiscoveryPosition(qc:QueryClient,owner:string):ObservedDiscoveryPosition|null{
  const v=positions.get(qc);return v?.owner===owner?v:null;
}
export function clearDiscoveryPosition(qc:QueryClient,owner:string){
  if(positions.get(qc)?.owner===owner)positions.delete(qc);
}

/** A peer notification may withdraw memory but must not re-delete the
 * shared IndexedDB checkpoint. QueryCache notifies synchronously during
 * cancellation/setData. Scope the suppression to that synchronous call
 * stack only, not its promises or any later genuine policy update. */
const peerWithdrawals=new WeakMap<QueryClient,Map<string,number>>();
export function memoryOnlyDiscoveryWithdrawal(qc:QueryClient,owner:string):boolean{
  return (peerWithdrawals.get(qc)?.get(owner)??0)>0;
}
export function withMemoryOnlyDiscoveryWithdrawal<T>(qc:QueryClient,owner:string,run:()=>T):T{
  let owners=peerWithdrawals.get(qc);if(!owners){owners=new Map();peerWithdrawals.set(qc,owners);}
  const depth=owners.get(owner)??0;owners.set(owner,depth+1);
  try{return run();}finally{
    if(depth)owners.set(owner,depth);else owners.delete(owner);
    if(!owners.size)peerWithdrawals.delete(qc);
  }
}
