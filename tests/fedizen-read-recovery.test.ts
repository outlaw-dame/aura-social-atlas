import {expect,test} from 'bun:test';
import {createReadRecovery,viewerReadDegraded,viewerStatus,homeReadDegraded,moderationReadDegraded,spotlightReadDegraded} from '../src/lib/fedizen-read-recovery';
const settled=(dataUpdateCount:number,errorUpdateCount=0,status:'success'|'error'='success')=>({status,fetchStatus:'idle' as const,dataUpdateCount,errorUpdateCount});
test('repeated successful refreshes do not exhaust a new outage recovery budget',()=>{
 const interval=createReadRecovery([20,40,80],false,true);
 const q={state:settled(1)};
 for(let n=1;n<=100;n++){q.state=settled(n);expect(interval(q,false)).toBe(false);}
 q.state=settled(101);expect(interval(q,true)).toBe(20);expect(interval(q,true)).toBe(20);
 q.state=settled(102);expect(interval(q,true)).toBe(40);
 q.state=settled(102,1,'error');expect(interval(q,true)).toBe(80);
 q.state=settled(102,2,'error');expect(interval(q,true)).toBe(80);
 q.state=settled(103);expect(interval(q,false)).toBe(false);
 q.state=settled(104);expect(interval(q,true)).toBe(20);
 expect(interval({state:settled(200)},true)).toBe(20);
});
test('Home recovery is limited and independent across query instances',()=>{
 const interval=createReadRecovery([30,60,120]);
 const q={state:{...settled(1),fetchStatus:'idle' as 'idle'|'fetching'|'paused'}};
 for(const [i,delay] of [30,60,120,false].entries()){q.state={...settled(i+1)};expect(interval(q,true)).toBe(delay);}
 q.state={...q.state,fetchStatus:'fetching'};expect(interval(q,true)).toBe(false);
 q.state={...q.state,fetchStatus:'paused'};expect(interval(q,true)).toBe(false);
 q.state=settled(5);expect(interval(q,false)).toBe(false);
 q.state=settled(6);expect(interval(q,true)).toBe(30);
});
test('temporary unavailability is not proof of disconnect or authorization',()=>{
 const bad={status:'success' as const,fetchStatus:'idle' as const,data:{connected:true,viewer:null}};
 expect(viewerReadDegraded(bad)).toBe(true);expect(viewerStatus(bad)).toBe('unavailable');
 expect(viewerStatus({...bad,fetchStatus:'fetching'})).toBe('checking');
 expect(viewerStatus({...bad,data:{connected:false,viewer:null}})).toBe('not-connected');
 expect(viewerReadDegraded({...bad,data:{connected:false,viewer:null}})).toBe(false);
 expect(viewerStatus({...bad,data:{connected:true,viewer:{id:'fixture'}}})).toBe('verified');
 expect(viewerStatus({...bad,status:'error',data:{connected:true,viewer:{id:'old'}}})).toBe('unavailable');
 expect(homeReadDegraded({status:'success',data:{connected:true,error:'expired'}})).toBe(false);
 expect(homeReadDegraded({status:'success',data:{connected:true,error:'unavailable'}})).toBe(true);
 expect(moderationReadDegraded({status:'error',data:{state:'ready'}})).toBe(true);
 expect(moderationReadDegraded({status:'success',data:{state:'unavailable'}})).toBe(true);
});

test('recent Spotlight recovers after arbitrary successful refreshes without treating missing policy as ready',()=>{
 const recover=createReadRecovery([30,60,120],120,true);const q={state:settled(42)};
 expect(recover(q,spotlightReadDegraded({status:'success',data:{moderation:true}}))).toBe(120);
 q.state=settled(43);expect(recover(q,spotlightReadDegraded({status:'success',data:{moderation:null}}))).toBe(30);
 q.state=settled(43,1,'error');expect(recover(q,spotlightReadDegraded({status:'error',data:{moderation:true}}))).toBe(60);
 q.state=settled(44);expect(recover(q,false)).toBe(120);
 q.state=settled(45);expect(recover(q,true)).toBe(30);
});
