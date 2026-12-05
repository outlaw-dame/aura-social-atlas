import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {applyDiscoveryDelta,validDiscoveryCheckpoint,validDiscoveryDelta,sameDiscoveryCheckpoint,type DiscoveryCheckpoint} from '../src/lib/semantic/discovery-checkpoint';
const h=(s:string)=>s.repeat(64);
const now=1000,hub='00000000-0000-4000-8000-000000000001';
const base:DiscoveryCheckpoint={owner:'00000000-0000-4000-8000-000000000002',scope:h('a'),revision:h('b'),hub,offset:'offset_1',identities:[h('c'),h('d'),h('e')],needsRead:false,expiresAt:now+300000};
const delta={previous:h('b'),revision:h('f'),add:[h('1')],change:[h('c')],remove:[h('d')]};
describe('atomic device discovery checkpoint',()=>{
  test('delta removes changed/removed identities, never admits an unverified addition',()=>{
    const next=applyDiscoveryDelta(base,delta,hub,'offset_2',now);
    expect(next).toEqual({...base,revision:h('f'),offset:'offset_2',identities:[h('e')],needsRead:true});
    expect(next?.expiresAt).toBe(base.expiresAt);
    expect(base.identities).toHaveLength(3);
  });
  test('reject gap, replay, expiry, other hub, ambiguous hashes or unrecognized fields',()=>{
    expect(applyDiscoveryDelta(base,{...delta,previous:h('0')},hub,'offset_2',now)).toBeNull();
    expect(applyDiscoveryDelta(base,delta,hub,'offset_2',base.expiresAt)).toBeNull();
    expect(applyDiscoveryDelta(base,delta,base.owner,'offset_2',now)).toBeNull();
    expect(validDiscoveryDelta({...delta,add:[h('c')]})).toBe(false);
    expect(validDiscoveryCheckpoint({...base,content:'forbidden'},now)).toBe(false);
    expect(validDiscoveryCheckpoint({...base,offset:'invalid offset'},now)).toBe(false);
    const next=applyDiscoveryDelta(base,delta,hub,'offset_2',now)!;
    expect(applyDiscoveryDelta(next,delta,hub,'offset_2',now)).toBeNull();
  });
  test('CAS compares exact scope, revision, opaque offset and identity set',()=>{
    expect(sameDiscoveryCheckpoint(base,{...base,identities:[...base.identities]})).toBe(true);
    for(const changed of [{...base,scope:h('0')},{...base,offset:'offset_2'},{...base,needsRead:true},{...base,identities:[h('e')]}])expect(sameDiscoveryCheckpoint(base,changed)).toBe(false);
  });
  test('storage upgrade preserves existing posts and CAS uses one transaction',()=>{
    const db=readFileSync('src/lib/semantic/index-store.ts','utf8');
    expect(db).toContain('if(!db.objectStoreNames.contains(STORE))');
    expect(db).toContain('db.transaction([STORE,DISCOVERY_CHECKPOINT_STORE]');
    const store=readFileSync('src/lib/semantic/discovery-checkpoint-store.ts','utf8');
    expect(store).toContain("db.transaction(DISCOVERY_CHECKPOINT_STORE,'readwrite')");
    expect(store.indexOf('generation!==expected.generation')).toBeLessThan(store.indexOf('store.put('));
    expect(store.indexOf('sameDiscoveryCheckpoint(current,expected.checkpoint)')).toBeLessThan(store.indexOf('store.put('));
    expect(store).toContain('withdrawDiscoveryCheckpointInTransaction(tx.objectStore(DISCOVERY_CHECKPOINT_STORE),owner)');
    expect(db).toContain('withdrawDiscoveryCheckpointInTransaction(tx.objectStore(DISCOVERY_CHECKPOINT_STORE),uid)');
    expect(db).toContain('store.put({owner:DISCOVERY_CHECKPOINT_FENCE,generation});');
    expect(db).toContain('store.delete(owner);');
  });
});
