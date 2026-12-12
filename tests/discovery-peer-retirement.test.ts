import {describe,expect,test} from 'bun:test';
import {QueryClient,QueryObserver} from '@tanstack/react-query';
import {startDiscoveryPeerRetirement,publishDiscoveryPeerWithdrawal} from '../src/components/social/discovery-peer-retirement';
import {withdrawDiscoveryPeer} from '../src/components/social/originRepliesCache';
import {beginDiscoveryJournal,observeDiscoveryPosition,observedDiscoveryPosition,memoryOnlyDiscoveryWithdrawal} from '../src/components/social/discovery-journal-fence';
import {watchDiscoveryCheckpointPolicy} from '../src/components/social/discovery-checkpoint-seed';
const a='00000000-0000-4000-8000-000000000001',b='00000000-0000-4000-8000-000000000002';
const hint={v:1,kind:'withdraw'},h=(c:string)=>c.repeat(64);
function bus(){
  type Port={name:string;closed:boolean;onmessage:((event:MessageEvent)=>void)|null;postMessage:(value:unknown)=>void;close:()=>void};
  const ports:Port[]=[],messages:unknown[]=[];
  const open=(name:string)=>{
    const p:Port={name,closed:false,onmessage:null,postMessage:value=>{messages.push(value);for(const peer of ports)if(peer!==p&&!peer.closed&&peer.name===name)peer.onmessage?.({data:value} as MessageEvent);},close:()=>{p.closed=true;}};
    ports.push(p);return p;
  };
  return {ports,messages,open};
}
describe('cross-tab discovery withdrawal',()=>{
  test('only same owner, no content or positive authority, no rebroadcast or eager reads',async()=>{
    const first=new QueryClient(),peer=new QueryClient(),other=new QueryClient(),transport=bus();
    const key=['spotlight-viewer',a,'ingestion','selected','followed',1],otherKey=['spotlight-viewer',b,'ingestion'];
    const old={items:['private'],moderation:true},at=Date.now()-1000;
    peer.setQueryData(key,old,{updatedAt:at});peer.setQueryData(otherKey,old);
    peer.setQueryData(['fedizen-hidden-accounts',a],{state:'ready',accounts:[]});
    peer.setQueryData(['origin-replies',a,'host','id'],{replies:['old']});
    peer.setQueryData(['relay-action-target',a,'id'],{post:{id:'old'}});
    let reads=0,otherReceives=0,pending:Promise<void>|undefined;
    const observer=new QueryObserver(peer,{queryKey:key,queryFn:async()=>{reads++;return old;},staleTime:Infinity}),unsubscribe=observer.subscribe(()=>{});
    const journal=beginDiscoveryJournal(peer,a);observeDiscoveryPosition(peer,a,h('a'),{hub:b,offset:'batch'});
    const stop1=startDiscoveryPeerRetirement(first,a,()=>true,async()=>{},transport.open);
    const stop2=startDiscoveryPeerRetirement(peer,a,()=>true,()=>pending=withdrawDiscoveryPeer(peer,a,()=>true),transport.open);
    const stop3=startDiscoveryPeerRetirement(other,b,()=>true,async()=>{otherReceives++;},transport.open);
    try{
      publishDiscoveryPeerWithdrawal(first,b);expect(transport.messages).toEqual([]);
      publishDiscoveryPeerWithdrawal(first,a);await pending;
      expect(transport.messages).toEqual([hint]);expect(otherReceives).toBe(0);
      expect(journal.current()).toBe(false);expect(observedDiscoveryPosition(peer,a)).toBeNull();
      expect(peer.getQueryData(key)).toEqual({items:[],moderation:null});expect(peer.getQueryState(key)?.dataUpdatedAt).toBe(at);
      expect(peer.getQueryData(otherKey)).toBe(old);
      expect(peer.getQueryData(['fedizen-hidden-accounts',a])).toEqual({state:'unavailable'});
      expect(peer.getQueryData(['origin-replies',a,'host','id'])).toEqual({replies:[]});
      expect(peer.getQueryData(['relay-action-target',a,'id'])).toEqual({post:null,error:'unavailable'});expect(reads).toBe(0);
    }finally{stop1();stop2();stop3();unsubscribe();first.clear();peer.clear();other.clear();}
  });
  test('retired session or malformed message cannot trigger a withdrawal; channel replacement cleans up',async()=>{
    const qc=new QueryClient(),transport=bus();let current=true,withdrawals=0;
    const stop=startDiscoveryPeerRetirement(qc,a,()=>current,async()=>{withdrawals++;},transport.open);
    const old=transport.ports[0]!,late=old.onmessage!;
    try{
      for(const invalid of [null,{},'withdraw',{...hint,owner:b},{v:1,kind:'authorize'},{v:2,kind:'withdraw'}])late({data:invalid} as MessageEvent);
      expect(withdrawals).toBe(0);
      current=false;late({data:hint} as MessageEvent);expect(withdrawals).toBe(0);
      const stop2=startDiscoveryPeerRetirement(qc,b,()=>true,async()=>{withdrawals++;},transport.open);
      expect(old.closed).toBe(true);late({data:hint} as MessageEvent);expect(withdrawals).toBe(0);
      stop();publishDiscoveryPeerWithdrawal(qc,b);expect(transport.messages).toEqual([hint]);stop2();
      publishDiscoveryPeerWithdrawal(qc,b);expect(transport.messages).toHaveLength(1);
    }finally{stop();qc.clear();}
  });
  test('in-flight query cannot restore body after a peer withdrawal',async()=>{
    const qc=new QueryClient(),key=['spotlight-viewer',a,'ingestion'];
    const old={items:['old'],moderation:true};qc.setQueryData(key,old);
    let finish!:(value:typeof old)=>void;
    const observer=new QueryObserver(qc,{queryKey:key,queryFn:({signal})=>{void signal;return new Promise(resolve=>{finish=resolve;});},staleTime:Infinity}),unsubscribe=observer.subscribe(()=>{});
    try{
      const read=observer.refetch();await Promise.resolve();
      await withdrawDiscoveryPeer(qc,a,()=>true);finish(old);await read;
      expect(qc.getQueryData(key)).toEqual({items:[],moderation:null});
    }finally{unsubscribe();qc.clear();}
  });
});

test('real policy watcher retires memory on peer withdrawal without deleting shared checkpoint',async()=>{
  const qc=new QueryClient(),key=['fedizen-hidden-accounts',a];
  const ready={state:'ready',accounts:[]};qc.setQueryData(key,ready);
  let clears=0;
  const stop=watchDiscoveryCheckpointPolicy(qc,a,async()=>{clears++;});
  const flight=beginDiscoveryJournal(qc,a);
  try{
    await withdrawDiscoveryPeer(qc,a,()=>true);
    expect(flight.current()).toBe(false);expect(qc.getQueryData(key)).toEqual({state:'unavailable'});expect(clears).toBe(0);
    expect(memoryOnlyDiscoveryWithdrawal(qc,a)).toBe(false);
    qc.setQueryData(key,{state:'ready',accounts:['new']});
    expect(clears).toBe(1);
  }finally{stop();qc.clear();}
});
