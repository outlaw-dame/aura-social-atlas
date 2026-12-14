import { QueryClient,QueryObserver,focusManager } from '@tanstack/react-query';
import {createReadRecovery,viewerReadDegraded,viewerStatus} from '../../src/lib/fedizen-read-recovery';
/** Isolated synthetic React fixture. Uses the actual production hook;
 * no account, server function, provider, network, or app cache. */
import {useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {useFeedLatencyProbe} from '../../src/components/social/useFeedLatencyProbe';
import type {FeedLatencyReport,FeedLatencySurface} from '../../src/lib/feed-latency';
type View={surface:FeedLatencySurface;scope:string;active:boolean;ready:boolean;root:boolean;card:boolean;committed:boolean};
const reports:FeedLatencyReport[]=[];
const info=console.info.bind(console);
console.info=(...args:unknown[])=>{
  if(args[0]==='Atlas feed diagnostics'&&args.length===2)reports.push(structuredClone(args[1]) as FeedLatencyReport);
  else info(...args);
};
function Probe({view}:{view:View}){
  const root=useRef<HTMLDivElement|null>(null);
  const attach=useFeedLatencyProbe({surface:view.surface,scope:view.scope,active:view.active,ready:view.ready,committed:view.committed,root});
  return view.root?<div id="feed" ref={attach}>{view.card?<article data-atlas-feed-card="true">Synthetic cleared card</article>:<div aria-label="Loading"/>}</div>:null;
}
let view:View={surface:'home-desktop',scope:'initial',active:false,ready:false,root:false,card:false,committed:false};
const root=createRoot(document.getElementById('app')!);
function update(next:Partial<View>){
  view={...view,...next};
  flushSync(()=>root.render(<Probe view={view}/>));
}
function appendCard(){
  const node=document.getElementById('feed');if(!node)throw Error('Missing fixture root');
  const card=document.createElement('article');card.dataset.atlasFeedCard='true';card.textContent='Synthetic cleared card';node.append(card);
}
update({});
async function recoveryScenario(){
  const qc=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const key=['fixture-viewer'];
  const recovery=createReadRecovery([40,80,160],false,true);
  const viewer={id:'synthetic'};
  let available=true,calls=0;
  const wait=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
  const until=async(check:()=>boolean)=>{
    for(let i=0;i<100;i++){if(check())return;await wait(20);}
    throw Error('Recovery condition did not settle');
  };
  const read=async()=>{calls++;await wait(15);return {connected:true,viewer:available?viewer:null};};
  const options={queryKey:key,queryFn:read,staleTime:(q:any)=>viewerReadDegraded(q.state)?0:90_000,retry:false,refetchInterval:(q:any)=>recovery(q,viewerReadDegraded(q.state)),refetchIntervalInBackground:false,refetchOnWindowFocus:(q:any)=>viewerReadDegraded(q.state)?'always' as const:true};
  for(let i=0;i<16;i++)qc.setQueryData(key,{connected:true,viewer});
  const a=new QueryObserver(qc,options),b=new QueryObserver(qc,options);
  qc.mount();focusManager.setFocused(false);
  const offA=a.subscribe(()=>{}),offB=b.subscribe(()=>{});
  try{
    available=false;
    await a.refetch({cancelRefetch:false});
    const first=calls;
    if(first!==1||viewerStatus(a.getCurrentResult())!=='unavailable')throw Error('Initial outage not represented');
    await wait(230);
    if(calls!==first)throw Error('Background interval requested profile');
    available=true;focusManager.setFocused(true);
    await until(()=>viewerStatus(a.getCurrentResult())==='verified');
    if(calls!==first+1||viewerStatus(b.getCurrentResult())!=='verified')throw Error('Foreground recovery not shared');
    available=false;await a.refetch({cancelRefetch:false});
    const second=calls;
    available=true;
    await until(()=>viewerStatus(a.getCurrentResult())==='verified');
    if(calls!==second+1)throw Error('Consecutive outage recovery did not reset or duplicated');
    const recovered=calls;
    await wait(230);
    if(calls!==recovered)throw Error('Healthy identity continued polling');
    return {priorUpdates:16,hiddenRequests:0,foregroundRequests:1,secondRecoveryRequests:1,healthyExtraRequests:0};
  }finally{offA();offB();qc.unmount();qc.clear();focusManager.setFocused(undefined);}
}
Object.assign(window,{feedLatencyFixture:{update,appendCard,reports:()=>structuredClone(reports),recoveryScenario}});
