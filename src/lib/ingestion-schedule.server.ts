/** One loop per runtime, no page-triggered reads. The database claim remains
 * authoritative across processes. No timers when disabled. */
export type ScheduleDeps = {
  enabled: () => boolean;
  run: () => Promise<unknown>;
  schedule: (task: () => void, delayMs: number) => () => void;
  initialDelay: () => number;
};
export function startIngestionSchedule(deps: ScheduleDeps): () => void {
  let stopped=false;
  let cancel: (()=>void)|null=null;
  const arm=(delay:number)=>{
    if(stopped || !deps.enabled()) return;
    cancel=deps.schedule(()=>{
      cancel=null;
      if(stopped || !deps.enabled()) return;
      void Promise.resolve().then(deps.run).catch(()=>undefined).finally(()=>{
        arm(60_000);
      });
    },delay);
  };
  if(deps.enabled()) arm(Math.max(0,Math.min(10_000,deps.initialDelay())));
  return ()=>{stopped=true;cancel?.();cancel=null;};
}
