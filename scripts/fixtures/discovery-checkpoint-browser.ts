import {clearDiscoveryCheckpoint,commitDiscoveryCheckpoint,commitFreshDiscoveryCheckpoint,readDiscoveryCheckpointState,withdrawDiscoveryCheckpointIfCurrent} from '../../src/lib/semantic/discovery-checkpoint-store';
import {applyDiscoveryDelta,type DiscoveryCheckpoint} from '../../src/lib/semantic/discovery-checkpoint';
import {clearIndex,indexSize,openSemanticDatabase,DISCOVERY_CHECKPOINT_STORE,DISCOVERY_CHECKPOINT_FENCE,withdrawDiscoveryCheckpointInTransaction} from '../../src/lib/semantic/index-store';

const hash=(ch:string)=>ch.repeat(64);
const owner='00000000-0000-4000-8000-000000000001';
const other='00000000-0000-4000-8000-000000000002';
const hub='00000000-0000-4000-8000-000000000003';
const scope=hash('a');
function checkpoint(uid=owner,revision=hash('b'),offset='offset_1'):DiscoveryCheckpoint{
  return {owner:uid,scope,revision,hub,offset,identities:[hash('c'),hash('d')],needsRead:false,expiresAt:Date.now()+240000};
}
async function seedV1(){
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{
    const r=indexedDB.open('atlas-semantic',1);
    r.onupgradeneeded=()=>{
      const store=r.result.createObjectStore('posts',{keyPath:'key'});
      store.createIndex('index',['uid','model','at']);
    };
    r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
  });
  try{await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction('posts','readwrite');
    for(const uid of [owner,other])tx.objectStore('posts').put({key:uid+'|fixture|one',uid,model:'fixture',id:'one',at:1,vec:new Float32Array([1]),post:{paragraphs:['fixture']}});
    tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
  });}finally{db.close();}
}
/** Emulate a real prior release: upgrade v1 to v2, preserving posts and
 * writing the unwrapped Recent record before the app opens v3. */
async function seedV2(){
  const legacy=checkpoint(other);
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{
    const r=indexedDB.open('atlas-semantic',2);
    r.onupgradeneeded=()=>r.result.createObjectStore(DISCOVERY_CHECKPOINT_STORE,{keyPath:'owner'});
    r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
  });
  try{await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite');tx.objectStore(DISCOVERY_CHECKPOINT_STORE).put(legacy);
    tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
  });}finally{db.close();}
  return legacy;
}
async function rejectsV2(){
  return new Promise<boolean>(resolve=>{
    const r=indexedDB.open('atlas-semantic',2);
    r.onsuccess=()=>{r.result.close();resolve(false);};r.onerror=()=>resolve(r.error?.name==='VersionError');r.onblocked=()=>resolve(false);
  });
}
async function abortWithdrawal(uid:string){
  const db=await openSemanticDatabase();
  try{await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite'),store=tx.objectStore(DISCOVERY_CHECKPOINT_STORE);
    let staged=false;
    withdrawDiscoveryCheckpointInTransaction(store,uid);
    const read=store.get(uid);
    read.onsuccess=()=>{staged=read.result===undefined;tx.abort();};
    tx.onabort=()=>staged?resolve():reject(Error('Withdrawal was not staged'));
    tx.oncomplete=()=>reject(Error('Unexpected commit'));
    tx.onerror=()=>reject(tx.error);
  });}finally{db.close();}
}
/** Leave an actual write transaction open, with a verified staged deletion.
 * The runner terminates its isolated browser group, then reopens the profile.
 * A bounded keepalive prevents a failed test from keeping a lock forever. */
async function stageCrashWithdrawal(uid:string){
  const db=await openSemanticDatabase();
  return new Promise<void>((resolve,reject)=>{
    const tx=db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite'),store=tx.objectStore(DISCOVERY_CHECKPOINT_STORE);
    const deadline=Date.now()+15000;
    withdrawDiscoveryCheckpointInTransaction(store,uid);
    const first=store.get(uid);
    first.onsuccess=()=>{
      if(first.result!==undefined){tx.abort();reject(Error('Deletion not staged'));return;}
      const keep=()=>{
        if(Date.now()>=deadline){tx.abort();return;}
        const r=store.get(DISCOVERY_CHECKPOINT_FENCE);r.onsuccess=keep;
      };
      keep();resolve();
    };
    tx.onabort=()=>{db.close();reject(Error('Crash fixture aborted'));};
    tx.oncomplete=()=>{db.close();reject(Error('Crash fixture committed unexpectedly'));};
    tx.onerror=()=>{db.close();reject(tx.error);};
  });
}
const api={owner,other,scope,hub,hash,checkpoint,seedV1,read:readDiscoveryCheckpointState,commit:(uid:string,expected:Parameters<typeof commitDiscoveryCheckpoint>[1],next:DiscoveryCheckpoint,current=true)=>commitDiscoveryCheckpoint(uid,expected,next,()=>current),fresh:(uid:string,expected:Parameters<typeof commitFreshDiscoveryCheckpoint>[1],next:DiscoveryCheckpoint,current=true)=>commitFreshDiscoveryCheckpoint(uid,expected,next,()=>current),clear:clearDiscoveryCheckpoint,withdraw:(uid:string,expected:Parameters<typeof withdrawDiscoveryCheckpointIfCurrent>[1],current=true)=>withdrawDiscoveryCheckpointIfCurrent(uid,expected,()=>current),clearIndex,indexSize,apply:applyDiscoveryDelta,abortWithdrawal,stageCrashWithdrawal};
Object.assign(window,{checkpointFixture:{...api,seedV2,rejectsV2,readSelected:(uid:string,scope?:string)=>readDiscoveryCheckpointState(uid,scope,'selected'),freshSelected:(uid:string,expected:Parameters<typeof commitFreshDiscoveryCheckpoint>[1],next:DiscoveryCheckpoint)=>commitFreshDiscoveryCheckpoint(uid,expected,next,()=>true,'selected'),deltaSelected:(uid:string,expected:Parameters<typeof commitDiscoveryCheckpoint>[1],next:DiscoveryCheckpoint)=>commitDiscoveryCheckpoint(uid,expected,next,()=>true,'selected'),withdrawSelected:(uid:string,expected:Parameters<typeof withdrawDiscoveryCheckpointIfCurrent>[1])=>withdrawDiscoveryCheckpointIfCurrent(uid,expected,()=>true,'selected')}});
