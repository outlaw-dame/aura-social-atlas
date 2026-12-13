import {useCallback,useEffect,useRef,useState,type RefObject} from 'react';
import {createFeedLatencySample,FEED_LATENCY_MAX_MS,type FeedLatencySurface} from '@/lib/feed-latency';
type Input={surface:FeedLatencySurface;scope:string|undefined;active:boolean;ready:boolean;committed?:boolean;root?:RefObject<HTMLDivElement|null>};
/** Mount/visible activation to first filter-rendered card commit proxy.
 * Debug build only. No network telemetry, persistent history, or DOM text
 * inspection. One bounded sample per activation; hidden intervals reset. */
export function useFeedLatencyProbe(input:Input){
  const {surface,scope,active,ready,committed,root}=input;
  const enabled=import.meta.env.VITE_ATLAS_FEED_DIAGNOSTICS==='enabled';
  const [node,setNode]=useState<HTMLDivElement|null>(null);
  // The existing reading-position ref is assigned synchronously on every
  // mount. Diagnostic builds additionally notify React when a kept list
  // appears before its fresh query settles.
  const attach=useCallback((element:HTMLDivElement|null)=>{if(root)root.current=element;if(enabled)setNode(element);},[root,enabled]);
  const current=useRef<{key:string;start:number;sample:ReturnType<typeof createFeedLatencySample>;done:boolean}|null>(null);
  useEffect(()=>{
    if(!enabled||!active||!scope||typeof document==='undefined'){current.current=null;return;}
    const key=surface+'|'+scope;
    let timer:ReturnType<typeof setTimeout>|undefined,observer:MutationObserver|undefined;
    const stop=()=>{clearTimeout(timer);observer?.disconnect();observer=undefined;};
    const observe=()=>{
      const x=current.current;
      if(!x||x.key!==key||x.done||document.visibilityState!=='visible')return;
      const report=x.sample.observe(performance.now(),{ready,content:committed===true||!!node?.querySelector('[data-atlas-feed-card="true"]')});
      if(report){x.done=true;stop();console.info('Atlas feed diagnostics',report);}
    };
    const begin=()=>{
      stop();
      if(document.visibilityState!=='visible'){current.current=null;return;}
      if(current.current?.key!==key){const start=performance.now();current.current={key,start,sample:createFeedLatencySample(surface,start),done:false};}
      const x=current.current;if(!x||x.done)return;
      observe();if(x.done)return;
      if(node&&typeof MutationObserver!=='undefined'){
        observer=new MutationObserver(observe);observer.observe(node,{childList:true,subtree:true});
      }
      timer=setTimeout(observe,Math.max(0,x.start+FEED_LATENCY_MAX_MS-performance.now())+1);
    };
    begin();document.addEventListener('visibilitychange',begin);
    return ()=>{stop();document.removeEventListener('visibilitychange',begin);};
  },[surface,scope,active,ready,committed,node,enabled]);
  return attach;
}
