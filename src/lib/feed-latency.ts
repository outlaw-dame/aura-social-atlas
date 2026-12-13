/** Local opt-in timing only. Fixed surface names and quantized durations;
 * no identifiers, content, URLs, wall-clock timestamp or network egress. */
export type FeedLatencySurface='home-desktop'|'home-mobile'|'spotlight-desktop'|'spotlight-mobile';
export type FeedLatencyReport={surface:FeedLatencySurface;readyMs:number|null;firstContentMs:number|null;contentBeforeReady:boolean;outcome:'complete'|'timeout'};
export const FEED_LATENCY_MAX_MS=30_000;
const quantize=(n:number)=>Math.ceil(n/25)*25;
export function createFeedLatencySample(surface:FeedLatencySurface,start:number){
  let ready:number|null=null,first:number|null=null,done=false;
  return {
    observe(now:number,state:{ready:boolean;content:boolean}):FeedLatencyReport|null{
      if(done||!Number.isFinite(start)||!Number.isFinite(now)||now<start)return null;
      const elapsed=now-start;
      if(elapsed<=FEED_LATENCY_MAX_MS){
        if(state.ready&&ready===null)ready=elapsed;
        if(state.content&&first===null)first=elapsed;
      }
      const complete=ready!==null&&first!==null;
      if(!complete&&elapsed<FEED_LATENCY_MAX_MS)return null;
      done=true;
      return {surface,readyMs:ready===null?null:quantize(ready),firstContentMs:first===null?null:quantize(first),contentBeforeReady:first!==null&&(ready===null||first<ready),outcome:complete?'complete':'timeout'};
    },
  };
}
