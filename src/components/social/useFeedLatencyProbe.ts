import {useEffect,useRef,type RefObject} from 'react';
import {createFeedLatencySample,FEED_LATENCY_MAX_MS,type FeedLatencySurface} from '@/lib/feed-latency';
type Input={surface:FeedLatencySurface;scope:string|undefined;active:boolean;ready:boolean;committed?:boolean;root?:RefObject<HTMLElement|null>};
/** Mount/visible activation to first filter-rendered card commit proxy.
 * Debug build only. No network telemetry, persistent history, or DOM text
 * inspection. One bounded sample per activation; hidden intervals reset. */
export function useFeedLatencyProbe(input:Input){
  const {surface,scope,active,ready,committed,root}=input;
  const current=useRef<{key:string;start:number;sample:ReturnType<typeof createFeedLatencySample>;done:boolean}|null>(null);
  useEffect(()=>{
    if(import.meta.env.VITE_ATLAS_FEED_DIAGNOSTICS!=='enabled'||!active||!scope||typeof document==='undefined'){current.current=null;return;}
    const key=surface+'|'+scope;
    let timer:ReturnType<typeof setTimeout>|undefined,observer:MutationObserver|undefined;
    const stop=()=>{clearTimeout(timer);observer?.disconnect();observer=undefined;};
    const observe=()=>{
      const x=current.current;
      if(!x||x.key!==key||x.done||document.visibilityState!=='visible')return;
      const report=x.sample.observe(performance.now(),{ready,content:committed===true||!!root?.current?.querySelector('[data-atlas-feed-card="true"]')});
      if(report){x.done=true;stop();console.info('Atlas feed diagnostics',report);}
    };
    const begin=()=>{
      stop();
      if(document.visibilityState!=='visible'){current.current=null;return;}
      if(current.current?.key!==key){const start=performance.now();current.current={key,start,sample:createFeedLatencySample(surface,start),done:false};}
      const x=current.current;if(!x||x.done)return;
      observe();if(x.done)return;
      if(root?.current&&typeof MutationObserver!=='undefined'){
        observer=new MutationObserver(observe);observer.observe(root.current,{childList:true,subtree:true});
      }
      timer=setTimeout(observe,Math.max(0,x.start+FEED_LATENCY_MAX_MS-performance.now())+1);
    };
    begin();document.addEventListener('visibilitychange',begin);
    return ()=>{stop();document.removeEventListener('visibilitychange',begin);};
  },[surface,scope,active,ready,committed,root]);
}
