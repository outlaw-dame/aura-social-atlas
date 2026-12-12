/** Optional same-origin admission for Followed journal/incremental reads.
 * Web Locks carries only an owner-scoped lock name, never content or grant.
 * No queue, lease timer, persistent state, positive shared authority or
 * automatic fallback on contention/transport failure. */
export type FollowedReadLocks={
  request:<T>(name:string,options:{mode:'exclusive';ifAvailable:true},callback:(lock:unknown|null)=>Promise<T>)=>Promise<T>;
};
type Admission<T>={admitted:false}|{admitted:true;value:T|null};
const denied={admitted:false} as const;
const OWNER=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function browserLocks():FollowedReadLocks|null{
  if(typeof window==='undefined'||typeof navigator==='undefined')return null;
  try{return navigator.locks??null;}catch{return null;}
}
export async function admitFollowedRead<T>(owner:string,current:()=>boolean,read:()=>Promise<T>,locks:FollowedReadLocks|null=browserLocks()):Promise<Admission<T>>{
  if(!OWNER.test(owner)||!current())return denied;
  const run=async():Promise<Admission<T>>=>{
    if(!current())return denied;
    try{return {admitted:true,value:await read()};}catch{return {admitted:true,value:null};}
  };
  if(!locks)return run(); // unsupported browser retains prior bounded behavior
  try{
    return await locks.request('atlas-followed-read-v1:'+owner,{mode:'exclusive',ifAvailable:true},lock=>lock?run():Promise.resolve(denied));
  }catch{return denied;} // never double dispatch after a lock error
}
