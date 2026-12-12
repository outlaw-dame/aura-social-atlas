import type {QueryClient} from '@tanstack/react-query';
import {INGESTION_REFRESH_MS} from './ingestion-reconciliation';

type RefreshClock={
  now:()=>number;
  visible:()=>boolean;
  later:(run:()=>void,delay:number)=>()=>void;
  onVisibility:(run:()=>void)=>()=>void;
};
const browserClock:RefreshClock={
  now:Date.now,
  visible:()=>typeof document!=='undefined'&&document.visibilityState!=='hidden',
  later:(run,delay)=>{const timer=setTimeout(run,delay);return ()=>clearTimeout(timer);},
  onVisibility:run=>{if(typeof document==='undefined')return ()=>{};document.addEventListener('visibilitychange',run);return ()=>document.removeEventListener('visibilitychange',run);},
};
/** One timer replaces the Followed observer interval. Cache writes preserve
 * dataUpdatedAt; failed network reads use errorUpdatedAt to avoid retry spin.
 * Neither hidden tabs nor pending/paused requests arm a timer. */
export function startFollowedRefresh(qc:QueryClient,queryKey:readonly unknown[],current:()=>boolean,clock:RefreshClock=browserClock):()=>void{
  const exact={queryKey,exact:true} as const;
  const cache=qc.getQueryCache();
  // The mounted hook already owns this query. Filter unrelated cache events
  // by its exact hash instead of searching the cache for every feed update.
  const hash=cache.find(exact)?.queryHash;
  if(hash===undefined)return ()=>{};
  let stopped=false,cancel:(()=>void)|undefined;
  const clear=()=>{cancel?.();cancel=undefined;};
  const deadline=()=>{
    if(stopped||!current()||!clock.visible())return null;
    const query=cache.find(exact);
    if(!query?.isActive()||query.state.fetchStatus!=='idle')return null;
    const anchor=Math.max(query.state.dataUpdatedAt,query.state.errorUpdatedAt);
    return anchor>0?anchor+INGESTION_REFRESH_MS:null;
  };
  const schedule=()=>{
    clear();
    const due=deadline();
    if(due===null)return;
    cancel=clock.later(()=>{
      cancel=undefined;
      const next=deadline();
      if(next===null)return;
      if(clock.now()<next){schedule();return;}
      // Refetch only the exact active query; never cancel a concurrent read.
      void qc.refetchQueries({...exact,type:'active'},{cancelRefetch:false});
    },Math.max(0,due-clock.now()));
  };
  const unsubscribe=cache.subscribe(event=>{
    if(event.query.queryHash===hash&&event.type!=='observerResultsUpdated')schedule();
  });
  const unlisten=clock.onVisibility(schedule);
  schedule();
  return ()=>{stopped=true;clear();unsubscribe();unlisten();};
}
