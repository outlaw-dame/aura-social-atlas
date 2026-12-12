/** Same-origin, same-owner withdrawal hints only. One channel per active
 * application QueryClient; never send tokens, bodies, policy, receipts,
 * session IDs, or positive authorization. Durable Streams remains the
 * cross-device and reconnect path; no new server endpoint or polling. */
import type {QueryClient} from '@tanstack/react-query';
type Port={postMessage:(value:unknown)=>void;close:()=>void;onmessage:((event:MessageEvent)=>void)|null};
type Entry={owner:string;port:Port;current:()=>boolean;stop:()=>void};
const active=new WeakMap<QueryClient,Entry>();
const OWNER=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isWithdrawal=(v:unknown):boolean=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===2&&(v as {v?:unknown}).v===1&&(v as {kind?:unknown}).kind==='withdraw';
const browserPort=(name:string):Port|null=>typeof window!=='undefined'&&typeof BroadcastChannel!=='undefined'?new BroadcastChannel(name):null;
export function startDiscoveryPeerRetirement(qc:QueryClient,owner:string,current:()=>boolean,withdraw:()=>Promise<void>,open:(name:string)=>Port|null=browserPort):()=>void{
  active.get(qc)?.stop();
  if(!OWNER.test(owner)||!current())return ()=>{};
  let port:Port|null;
  try{port=open('atlas-discovery-withdraw-v1:'+owner);}catch{return ()=>{};}
  if(!port)return ()=>{};
  const channel=port;
  let stopped=false;
  const entry:Entry={owner,port:channel,current,stop:()=>{
    if(stopped)return;stopped=true;
    if(active.get(qc)===entry)active.delete(qc);
    channel.onmessage=null;
    try{channel.close();}catch{/* optional transport */}
  }};
  active.set(qc,entry);
  channel.onmessage=event=>{
    if(stopped||active.get(qc)!==entry||!current()||!isWithdrawal(event.data))return;
    try{void withdraw().catch(()=>undefined);}catch{/* no authorization from transport */}
  };
  return entry.stop;
}
export function publishDiscoveryPeerWithdrawal(qc:QueryClient,owner:string):void{
  const entry=active.get(qc);
  if(!entry||entry.owner!==owner||!entry.current())return;
  try{entry.port.postMessage({v:1,kind:'withdraw'});}catch{/* existing local and durable withdrawal remain */}
}
