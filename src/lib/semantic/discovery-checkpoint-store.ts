import {openSemanticDatabase,DISCOVERY_CHECKPOINT_STORE,DISCOVERY_CHECKPOINT_FENCE,withdrawDiscoveryCheckpointInTransaction} from './index-store';
import {validDiscoveryCheckpoint,sameDiscoveryCheckpoint,type DiscoveryCheckpoint} from './discovery-checkpoint';
export type DiscoveryCheckpointRead={generation:string|null;checkpoint:DiscoveryCheckpoint|null};
/** Missing is an initial generation; malformed is not a valid empty store. */
function generationOf(raw:unknown):string|null|undefined{
  if(raw===undefined)return null;
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return undefined;
  const v=raw as Record<string,unknown>;
  return Object.keys(v).length===2&&v.owner===DISCOVERY_CHECKPOINT_FENCE&&typeof v.generation==='string'&&/^[a-f0-9]{32}$/.test(v.generation)?v.generation:undefined;
}
/** Capture before starting the authorized refresh, not after it. The
 * withdrawal generation must travel with the expected checkpoint. */
export async function readDiscoveryCheckpointState(owner:string,scope?:string):Promise<DiscoveryCheckpointRead>{
  const db=await openSemanticDatabase();
  try{
    return await new Promise<DiscoveryCheckpointRead>((resolve,reject)=>{
      const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readonly'),store=tx.objectStore(DISCOVERY_CHECKPOINT_STORE);
      const fence=store.get(DISCOVERY_CHECKPOINT_FENCE),req=store.get(owner);
      tx.oncomplete=()=>{
        const generation=generationOf(fence.result);
        if(generation===undefined){reject(Error('Invalid discovery withdrawal generation'));return;}
        const v:unknown=req.result;
        const checkpoint=validDiscoveryCheckpoint(v)&&v.owner===owner&&(scope===undefined||v.scope===scope)?v:null;
        resolve({generation,checkpoint});
      };
      tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
    });
  }finally{db.close();}
}
/** Compare withdrawal generation AND checkpoint in one serialized transaction.
 * The global marker retains no owner identity; another owner's withdrawal
 * may conservatively require a fresh CAS, but cannot delete their checkpoint.
 * Callers must still hold live server authorization and local policy fences. */
export async function commitDiscoveryCheckpoint(owner:string,expected:DiscoveryCheckpointRead,next:DiscoveryCheckpoint,isCurrent:()=>boolean):Promise<boolean>{
  return compareAndCommit(owner,expected,next,isCurrent,false);
}
/** Only a fresh full-read caller may replace a captured scope/hub. It must
 * capture the owner record before its network read, not after screening. */
export async function commitFreshDiscoveryCheckpoint(owner:string,expected:DiscoveryCheckpointRead,next:DiscoveryCheckpoint,isCurrent:()=>boolean):Promise<boolean>{
  if(next.needsRead)return false;
  return compareAndCommit(owner,expected,next,isCurrent,true);
}
async function compareAndCommit(owner:string,expected:DiscoveryCheckpointRead,next:DiscoveryCheckpoint,isCurrent:()=>boolean,fresh:boolean):Promise<boolean>{
  if(!expected||!isCurrent()||next.owner!==owner||!validDiscoveryCheckpoint(next))return false;
  const db=await openSemanticDatabase();
  try{
    return await new Promise<boolean>((resolve,reject)=>{
      const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite'),store=tx.objectStore(DISCOVERY_CHECKPOINT_STORE);
      let written=false;
      const fence=store.get(DISCOVERY_CHECKPOINT_FENCE);
      fence.onsuccess=()=>{
        const generation=generationOf(fence.result);
        if(generation===undefined||generation!==expected.generation||!isCurrent())return;
        const req=store.get(owner);
        req.onsuccess=()=>{
          if(!isCurrent()||!validDiscoveryCheckpoint(next))return;
          const raw:unknown=req.result;
          const current=validDiscoveryCheckpoint(raw)?raw:null;
          if(!sameDiscoveryCheckpoint(current,expected.checkpoint))return;
          if(current&&(current.scope!==next.scope||current.hub!==next.hub)){
            if(!fresh)return;
            withdrawDiscoveryCheckpointInTransaction(store,owner);
          }
          store.put({...next,identities:[...next.identities]});written=true;
        };
      };
      tx.oncomplete=()=>resolve(written&&isCurrent());tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
    });
  }finally{db.close();}
}
export async function clearDiscoveryCheckpoint(owner:string):Promise<void>{
  const db=await openSemanticDatabase();
  try{await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite');
    withdrawDiscoveryCheckpointInTransaction(tx.objectStore(DISCOVERY_CHECKPOINT_STORE),owner);
    tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
  });}finally{db.close();}
}

/** Retire only the exact checkpoint that the pending journal read captured.
 * A late reset must never delete a different tab's newer checkpoint. */
export async function withdrawDiscoveryCheckpointIfCurrent(owner:string,expected:DiscoveryCheckpointRead,isCurrent:()=>boolean):Promise<boolean>{
  if(!expected?.checkpoint||expected.checkpoint.owner!==owner||!isCurrent())return false;
  const db=await openSemanticDatabase();
  try{return await new Promise<boolean>((resolve,reject)=>{
    const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite'),store=tx.objectStore(DISCOVERY_CHECKPOINT_STORE);
    let withdrawn=false;
    const fence=store.get(DISCOVERY_CHECKPOINT_FENCE);
    fence.onsuccess=()=>{
      const generation=generationOf(fence.result);
      if(generation===undefined||generation!==expected.generation||!isCurrent())return;
      const req=store.get(owner);
      req.onsuccess=()=>{
        if(!isCurrent())return;
        const raw:unknown=req.result;
        if(!validDiscoveryCheckpoint(raw)||!sameDiscoveryCheckpoint(raw,expected.checkpoint))return;
        withdrawDiscoveryCheckpointInTransaction(store,owner);withdrawn=true;
      };
    };
    tx.oncomplete=()=>resolve(withdrawn&&isCurrent());tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
  });}finally{db.close();}
}
