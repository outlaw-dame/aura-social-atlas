import {openSemanticDatabase,DISCOVERY_CHECKPOINT_STORE,DISCOVERY_CHECKPOINT_FENCE,withdrawDiscoveryCheckpointInTransaction,discoveryCheckpointKey,type DiscoveryCheckpointSlot} from './index-store';
import {validDiscoveryCheckpoint,sameDiscoveryCheckpoint,type DiscoveryCheckpoint} from './discovery-checkpoint';
export type DiscoveryCheckpointRead={generation:string|null;checkpoint:DiscoveryCheckpoint|null;slot?:'selected'};
// Preserve the legacy v2 Recent record exactly during the v3 upgrade. The second slot uses a wrapper
// under an owner-derived fixed key; neither tag nor host is stored.
function checkpointOf(raw:unknown,owner:string,slot:DiscoveryCheckpointSlot):DiscoveryCheckpoint|null{
  let v=raw;
  if(slot==='selected'){
    if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
    const row=raw as Record<string,unknown>;
    if(Object.keys(row).length!==2||row.owner!==discoveryCheckpointKey(owner,slot))return null;
    v=row.checkpoint;
  }
  return validDiscoveryCheckpoint(v)&&v.owner===owner?v:null;
}
const readSlot=(expected:DiscoveryCheckpointRead,slot:DiscoveryCheckpointSlot)=>(expected.slot??'recent')===slot;
/** Missing is an initial generation; malformed is not a valid empty store. */
function generationOf(raw:unknown):string|null|undefined{
  if(raw===undefined)return null;
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return undefined;
  const v=raw as Record<string,unknown>;
  return Object.keys(v).length===2&&v.owner===DISCOVERY_CHECKPOINT_FENCE&&typeof v.generation==='string'&&/^[a-f0-9]{32}$/.test(v.generation)?v.generation:undefined;
}
/** Capture before starting the authorized refresh, not after it. The
 * withdrawal generation must travel with the expected checkpoint. */
export async function readDiscoveryCheckpointState(owner:string,scope?:string,slot:DiscoveryCheckpointSlot='recent'):Promise<DiscoveryCheckpointRead>{
  const key=discoveryCheckpointKey(owner,slot);
  const db=await openSemanticDatabase();
  try{
    return await new Promise<DiscoveryCheckpointRead>((resolve,reject)=>{
      const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readonly'),store=tx.objectStore(DISCOVERY_CHECKPOINT_STORE);
      const fence=store.get(DISCOVERY_CHECKPOINT_FENCE),req=store.get(key);
      tx.oncomplete=()=>{
        const generation=generationOf(fence.result);
        if(generation===undefined){reject(Error('Invalid discovery withdrawal generation'));return;}
        const v=checkpointOf(req.result,owner,slot);
        const checkpoint=v&&(scope===undefined||v.scope===scope)?v:null;
        resolve({generation,checkpoint,...(slot==='selected'?{slot}: {})});
      };
      tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
    });
  }finally{db.close();}
}
/** Compare withdrawal generation AND checkpoint in one serialized transaction.
 * The global marker retains no owner identity; another owner's withdrawal
 * may conservatively require a fresh CAS, but cannot delete their checkpoint.
 * Callers must still hold live server authorization and local policy fences. */
export async function commitDiscoveryCheckpoint(owner:string,expected:DiscoveryCheckpointRead,next:DiscoveryCheckpoint,isCurrent:()=>boolean,slot:DiscoveryCheckpointSlot='recent'):Promise<boolean>{
  return compareAndCommit(owner,expected,next,isCurrent,false,slot);
}
/** Only a fresh full-read caller may replace a captured scope/hub. It must
 * capture the owner record before its network read, not after screening. */
export async function commitFreshDiscoveryCheckpoint(owner:string,expected:DiscoveryCheckpointRead,next:DiscoveryCheckpoint,isCurrent:()=>boolean,slot:DiscoveryCheckpointSlot='recent'):Promise<boolean>{
  if(next.needsRead)return false;
  return compareAndCommit(owner,expected,next,isCurrent,true,slot);
}
async function compareAndCommit(owner:string,expected:DiscoveryCheckpointRead,next:DiscoveryCheckpoint,isCurrent:()=>boolean,fresh:boolean,slot:DiscoveryCheckpointSlot):Promise<boolean>{
  const key=discoveryCheckpointKey(owner,slot);
  if(!expected||!readSlot(expected,slot)||!isCurrent()||next.owner!==owner||!validDiscoveryCheckpoint(next))return false;
  const db=await openSemanticDatabase();
  try{
    return await new Promise<boolean>((resolve,reject)=>{
      const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite'),store=tx.objectStore(DISCOVERY_CHECKPOINT_STORE);
      let written=false;
      const fence=store.get(DISCOVERY_CHECKPOINT_FENCE);
      fence.onsuccess=()=>{
        const generation=generationOf(fence.result);
        if(generation===undefined||generation!==expected.generation||!isCurrent())return;
        const req=store.get(key);
        req.onsuccess=()=>{
          if(!isCurrent()||!validDiscoveryCheckpoint(next))return;
          const current=checkpointOf(req.result,owner,slot);
          if(!sameDiscoveryCheckpoint(current,expected.checkpoint))return;
          if(current&&(current.scope!==next.scope||current.hub!==next.hub)){
            if(!fresh)return;
            withdrawDiscoveryCheckpointInTransaction(store,owner,slot);
          }
          const checkpoint={...next,identities:[...next.identities]};
          store.put(slot==='recent'?checkpoint:{owner:key,checkpoint});written=true;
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
export async function withdrawDiscoveryCheckpointIfCurrent(owner:string,expected:DiscoveryCheckpointRead,isCurrent:()=>boolean,slot:DiscoveryCheckpointSlot='recent'):Promise<boolean>{
  const key=discoveryCheckpointKey(owner,slot);
  if(!expected?.checkpoint||!readSlot(expected,slot)||expected.checkpoint.owner!==owner||!isCurrent())return false;
  const db=await openSemanticDatabase();
  try{return await new Promise<boolean>((resolve,reject)=>{
    const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite'),store=tx.objectStore(DISCOVERY_CHECKPOINT_STORE);
    let withdrawn=false;
    const fence=store.get(DISCOVERY_CHECKPOINT_FENCE);
    fence.onsuccess=()=>{
      const generation=generationOf(fence.result);
      if(generation===undefined||generation!==expected.generation||!isCurrent())return;
      const req=store.get(key);
      req.onsuccess=()=>{
        if(!isCurrent())return;
        const raw=checkpointOf(req.result,owner,slot);
        if(!raw||!sameDiscoveryCheckpoint(raw,expected.checkpoint))return;
        withdrawDiscoveryCheckpointInTransaction(store,owner,slot);withdrawn=true;
      };
    };
    tx.oncomplete=()=>resolve(withdrawn&&isCurrent());tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
  });}finally{db.close();}
}
