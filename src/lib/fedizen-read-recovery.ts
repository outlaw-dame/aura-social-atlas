/** Foreground query recovery based on consecutive settled failures, not
 * lifetime successful updates. No storage, credentials, timers or authority.
 * TanStack Query owns scheduling; each exact query object gets one counter
 * shared by its observers and is collectible when removed. */
type QueryState={status:'pending'|'error'|'success';fetchStatus:'fetching'|'paused'|'idle';dataUpdateCount:number;errorUpdateCount:number};
type Query={state:QueryState};
export function createReadRecovery(delays:readonly number[],healthy:number|false=false,continueAtCap=false){
  const entries=new WeakMap<Query,{data:number;error:number;failures:number}>();
  return (q:Query,degraded:boolean):number|false=>{
    const s=q.state;
    if(s.fetchStatus!=='idle'||s.status==='pending')return false;
    if(!degraded){entries.delete(q);return healthy;}
    const old=entries.get(q);
    const failures=old&&old.data===s.dataUpdateCount&&old.error===s.errorUpdateCount?old.failures:Math.min(delays.length+1,(old?.failures??0)+1);
    entries.set(q,{data:s.dataUpdateCount,error:s.errorUpdateCount,failures});
    return delays[failures-1]??(continueAtCap?delays[delays.length-1]??false:false);
  };
}
type ViewerState={status:'pending'|'error'|'success';fetchStatus:'fetching'|'paused'|'idle';data?:{connected:boolean;viewer:unknown}};
export function viewerReadDegraded(s:ViewerState):boolean{
  return s.status==='error'||(s.status==='success'&&s.data?.connected===true&&!s.data.viewer);
}
/** A missing profile is not a sign-out. Do not preserve stale profile
 * data or infer provider authorization from the Atlas login. */
export function viewerStatus(s:ViewerState):'checking'|'unavailable'|'not-connected'|'verified'{
  if(s.status==='success'&&s.data?.viewer&&s.data.connected)return 'verified';
  if(s.fetchStatus==='fetching'||s.status==='pending')return 'checking';
  if(s.status==='success'&&s.data?.connected===false)return 'not-connected';
  return 'unavailable';
}
export function moderationReadDegraded(s:{status:string;data?:{state:string}}):boolean{
  return s.status==='error'||s.data?.state==='unavailable';
}
export function homeReadDegraded(s:{status:string;data?:{connected:boolean;error?:string}}):boolean{
  return s.status==='error'||(s.data?.connected===true&&s.data.error==='unavailable');
}

/** Recent Spotlight's optional personalized sample may recover independently
 * of the mandatory shared policy. */
export function spotlightReadDegraded(s:{status:string;data?:{moderation?:unknown}}):boolean{
  return s.status==='error'||(s.status==='success'&&!s.data?.moderation);
}
