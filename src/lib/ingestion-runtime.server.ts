import { definePlugin } from 'nitro';
import { startIngestionSchedule } from './ingestion-schedule.server';

let stop: (()=>void)|null=null;
const enabled=()=>process.env.NODE_ENV==='production' &&
  process.env.ATLAS_INGESTION_SCHEDULER==='verified' &&
  process.env.ATLAS_INGESTION_CONSENT==='enabled' &&
  process.env.ATLAS_INGESTION_SAMPLE==='verified' &&
  process.env.ATLAS_INGESTION_SNAPSHOT==='verified' &&
  process.env.ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS==='verified' &&
  process.env.ATLAS_FEDIZEN_SHARED_BUDGET==='verified';

export default definePlugin(app=>{
  if(!enabled() || stop) return;
  stop=startIngestionSchedule({
    enabled,
    run: async()=>{
      const {runConfiguredIngestionSample}=await import('./ingestion-sampler.server');
      await runConfiguredIngestionSample();
    },
    schedule:(task,delay)=>{
      const timer=setTimeout(task,delay);
      if(typeof timer==='object' && 'unref' in timer) timer.unref();
      return ()=>clearTimeout(timer);
    },
    initialDelay:()=>Math.floor(Math.random()*10_000),
  });
  app.hooks.hook('close',()=>{stop?.();stop=null;});
});
