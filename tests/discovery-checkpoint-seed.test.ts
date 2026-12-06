import {describe,expect,test} from 'bun:test';
import {QueryClient,QueryObserver} from '@tanstack/react-query';
import {attachFullDiscoveryRead,captureFullDiscoveryRead,screenedCheckpoint,seedScreenedDiscoveryRead,watchDiscoveryCheckpointPolicy} from '../src/components/social/discovery-checkpoint-seed';
import {observeDiscoveryPosition,retireDiscoveryJournal,observedDiscoveryPosition} from '../src/components/social/discovery-journal-fence';
import {setSemanticSessionOwner} from '../src/lib/semantic/session-fence';
import type {IngestionSpotlightResult} from '../src/lib/ingestion-spotlight';
import type {SpotlightModeration} from '../src/lib/spotlight-curation';
import type {DiscoveryCheckpoint} from '../src/lib/semantic/discovery-checkpoint';
const h=(c:string)=>c.repeat(64);
const owner='00000000-0000-4000-8000-000000000001',hub='00000000-0000-4000-8000-000000000002';
const pos={hub,offset:'batch_1'},revision=h('b'),key=['spotlight-viewer',owner,'ingestion'];
const policy:SpotlightModeration={domainCoverage:'complete',blockedHandles:[],mutedHandles:[],blockedIds:[],mutedIds:[],blockedDomains:[]};
const entry=(id:string,identityHash:string)=>({item:{id,source:'Bonfire' as const,title:id,description:id,url:'https://example.org/'+id,provider:'example.org',sourceComplete:true,sourceAccounts:[{id:'author',handle:'a@example.org',actorUrl:'https://example.org/users/a'}]},subject:{id:'subject-'+id,paragraphs:[id]},identityHash});
const full=():IngestionSpotlightResult=>({items:[entry('one',h('c')),entry('two',h('d'))],moderation:true,sync:{scope:h('a'),revision,expiresAt:Date.now()+90000,receipt:'proof.'+h('e')}});
function screens(result:IngestionSpotlightResult,current=()=>true){
  return {source:{cleared:new Set(result.items.map(e=>e.subject.id)),policyReady:true,stillClear:current},card:{cleared:new Set(result.items.map(e=>e.item.id)),policyReady:true,stillClear:current}};
}
function fixture(){
  const qc=new QueryClient(),result=full(),writes:DiscoveryCheckpoint[]=[];
  setSemanticSessionOwner(owner);
  qc.setQueryData(['fedizen-hidden-accounts',owner],{state:'ready',policy});
  qc.setQueryData(['content-filters',owner],{filters:[]});
  observeDiscoveryPosition(qc,owner,revision,pos);
  const storage={read:async()=>({generation:null,checkpoint:null}),commit:async(_uid:string,_expected:unknown,next:DiscoveryCheckpoint,current:()=>boolean)=>{if(!current())return false;writes.push(next);return true;}};
  const observer=new QueryObserver(qc,{queryKey:key,queryFn:async()=>result,enabled:true,staleTime:Infinity});
  return {qc,result,writes,storage,observe:()=>{qc.setQueryData(key,result);return observer.subscribe(()=>{});},close:()=>{qc.clear();setSemanticSessionOwner(null);}};
}
describe('full discovery checkpoint initialization',()=>{
  test('only exact visible objects clearing both passes can be persisted',()=>{
    const result=full(),s=screens(result),observed={owner,revision,position:pos};
    const visible=[result.items[0].item,{...result.items[1].item}];
    expect(screenedCheckpoint(owner,result,observed,visible,policy,s.source,s.card)?.checkpoint.identities).toEqual([h('c')]);
    expect(screenedCheckpoint(owner,result,observed,visible,policy,{...s.source,cleared:new Set()},s.card)?.checkpoint.identities).toEqual([]);
    expect(screenedCheckpoint(owner,result,observed,visible,{...policy,blockedDomains:['example.org']},s.source,s.card)?.checkpoint.identities).toEqual([]);
    expect(screenedCheckpoint(owner,result,{...observed,revision:h('f')},visible,policy,s.source,s.card)).toBeNull();
    expect(screenedCheckpoint(owner,result,observed,visible,policy,s.source,{...s.card,stillClear:()=>false})).toBeNull();
    const duplicate={...result,items:[...result.items,entry('third',h('c'))]};
    expect(screenedCheckpoint(owner,duplicate,observed,visible,policy,s.source,s.card)?.checkpoint.identities).toEqual([]);
  });
  test('one captured full response seeds once; a copied or projected response cannot seed',async()=>{
    const f=fixture();let unsub=()=>{};
    try{
      const capture=await captureFullDiscoveryRead(f.qc,owner,new AbortController().signal,f.storage);
      expect(capture).not.toBeNull();attachFullDiscoveryRead(f.result,capture);unsub=f.observe();
      const s=screens(f.result),visible=f.result.items.map(e=>e.item);
      expect(await seedScreenedDiscoveryRead(f.qc,owner,{...f.result},visible,s.source,s.card)).toBe(false);
      expect(await seedScreenedDiscoveryRead(f.qc,owner,f.result,visible,s.source,s.card)).toBe(true);
      expect(await seedScreenedDiscoveryRead(f.qc,owner,f.result,visible,s.source,s.card)).toBe(false);
      expect(f.writes).toHaveLength(1);expect(f.writes[0].identities).toEqual([h('c'),h('d')]);
      expect(JSON.stringify(f.writes)).not.toContain('proof.');
    }finally{unsub();f.close();}
  });
  test('selected full read seeds only the captured selected query and slot',async()=>{
    const f=fixture(),selectedKey=[...key,'selected','tag:gardening',1],slots:string[]=[];
    const observer=new QueryObserver(f.qc,{queryKey:selectedKey,queryFn:async()=>f.result,staleTime:Infinity});
    let unsub=()=>{};
    try{
      const storage={read:async(_uid:string,slot:string)=>{slots.push('read:'+slot);return {generation:null,checkpoint:null,slot:'selected' as const};},commit:async(_uid:string,_expected:unknown,_next:DiscoveryCheckpoint,current:()=>boolean,slot:string)=>{if(!current())return false;slots.push('commit:'+slot);return true;}};
      const capture=await captureFullDiscoveryRead(f.qc,owner,new AbortController().signal,storage,'selected',selectedKey);
      attachFullDiscoveryRead(f.result,capture);f.qc.setQueryData(selectedKey,f.result);unsub=observer.subscribe(()=>{});
      const s=screens(f.result);expect(await seedScreenedDiscoveryRead(f.qc,owner,f.result,f.result.items.map(e=>e.item),s.source,s.card)).toBe(true);
      expect(slots).toEqual(['read:selected','commit:selected']);expect(f.qc.getQueryData(key)).toBeUndefined();
    }finally{unsub();f.close();}
  });
  test('withdrawal, changed filter, new revision, session switch or aborted read cannot seed',async()=>{
    for(const scenario of ['retire','filter','revision','session','abort'] as const){
      const f=fixture(),controller=new AbortController();let unsub=()=>{};
      try{
        const capture=await captureFullDiscoveryRead(f.qc,owner,controller.signal,f.storage);
        attachFullDiscoveryRead(f.result,capture);unsub=f.observe();
        if(scenario==='retire')retireDiscoveryJournal(f.qc,owner);
        if(scenario==='filter')f.qc.setQueryData(['content-filters',owner],{filters:['changed']});
        if(scenario==='revision')observeDiscoveryPosition(f.qc,owner,h('f'),pos);
        if(scenario==='session')setSemanticSessionOwner('other');
        if(scenario==='abort')controller.abort();
        const s=screens(f.result);expect(await seedScreenedDiscoveryRead(f.qc,owner,f.result,f.result.items.map(e=>e.item),s.source,s.card)).toBe(false);expect(f.writes).toEqual([]);
      }finally{unsub();f.close();}
    }
  });
  test('root watcher retires on changed owner policy, not equal refresh or other owners',async()=>{
    const f=fixture(),withdrawn:string[]=[];
    const stop=watchDiscoveryCheckpointPolicy(f.qc,owner,async uid=>{withdrawn.push(uid);});
    try{
      f.qc.setQueryData(['content-filters',owner],{filters:[]});
      f.qc.setQueryData(['content-filters','other'],{filters:['changed']});
      expect(withdrawn).toEqual([]);expect(observedDiscoveryPosition(f.qc,owner)).not.toBeNull();
      f.qc.setQueryData(['content-filters',owner],{filters:['changed']});
      expect(withdrawn).toEqual([owner]);expect(observedDiscoveryPosition(f.qc,owner)).toBeNull();
      stop();f.qc.setQueryData(['content-filters',owner],{filters:['again']});
      expect(withdrawn).toEqual([owner]);
    }finally{stop();f.close();}
  });
  test('no valid observed live position means no disk read',async()=>{
    const f=fixture();let reads=0;
    try{retireDiscoveryJournal(f.qc,owner);expect(observedDiscoveryPosition(f.qc,owner)).toBeNull();
      expect(await captureFullDiscoveryRead(f.qc,owner,new AbortController().signal,{...f.storage,read:async()=>{reads++;return {generation:null,checkpoint:null};}})).toBeNull();expect(reads).toBe(0);
    }finally{f.close();}
  });
});
