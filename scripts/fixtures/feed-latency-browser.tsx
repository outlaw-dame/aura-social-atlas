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
Object.assign(window,{feedLatencyFixture:{update,appendCard,reports:()=>structuredClone(reports)}});
