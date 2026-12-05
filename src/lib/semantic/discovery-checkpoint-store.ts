import {openSemanticDatabase,DISCOVERY_CHECKPOINT_STORE} from './index-store';
import {validDiscoveryCheckpoint,sameDiscoveryCheckpoint,type DiscoveryCheckpoint} from './discovery-checkpoint';
export async function readDiscoveryCheckpoint(owner:string,scope:string,now=Date.now()):Promise<DiscoveryCheckpoint|null>{
  const db=await openSemanticDatabase();
  try{
    return await new Promise<DiscoveryCheckpoint|null>((resolve,reject)=>{
      const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readonly');
      const req=tx.objectStore(DISCOVERY_CHECKPOINT_STORE).get(owner);
      let result:DiscoveryCheckpoint|null=null;
      req.onsuccess=()=>{const v:unknown=req.result;if(validDiscoveryCheckpoint(v,now)&&v.owner===owner&&v.scope===scope)result=v;};
      tx.oncomplete=()=>resolve(result);tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
    });
  }finally{db.close();}
}
/** A stale async read or another tab must not overwrite a newer checkpoint.
 * Caller must use a live authenticated owner/grant/policy fence. The IDB
 * read+compare+put is one serialized readwrite transaction. */
export async function commitDiscoveryCheckpoint(owner:string,expected:DiscoveryCheckpoint|null,next:DiscoveryCheckpoint,isCurrent:()=>boolean):Promise<boolean>{
  if(!isCurrent()||next.owner!==owner||!validDiscoveryCheckpoint(next))return false;
  const db=await openSemanticDatabase();
  try{
    return await new Promise<boolean>((resolve,reject)=>{
      const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite'),store=tx.objectStore(DISCOVERY_CHECKPOINT_STORE);
      let written=false;
      const req=store.get(owner);
      req.onsuccess=()=>{
        if(!isCurrent()||!validDiscoveryCheckpoint(next))return;
        const raw:unknown=req.result;
        const current=validDiscoveryCheckpoint(raw)?raw:null;
        if(!sameDiscoveryCheckpoint(current,expected))return;
        if(current&&current.scope!==next.scope)return;
        store.put({...next,identities:[...next.identities]});written=true;
      };
      tx.oncomplete=()=>resolve(written&&isCurrent());tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
    });
  }finally{db.close();}
}
export async function clearDiscoveryCheckpoint(owner:string):Promise<void>{
  const db=await openSemanticDatabase();
  try{await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite');
    tx.objectStore(DISCOVERY_CHECKPOINT_STORE).delete(owner);
    tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
  });}finally{db.close();}
}
