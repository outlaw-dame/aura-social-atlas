import { describe, expect, test } from 'bun:test';
import { startIngestionSchedule } from '../src/lib/ingestion-schedule.server';
const tick=async()=>{for(let i=0;i<8;i++)await Promise.resolve();};

describe('ingestion runtime loop',()=>{
  test('disabled installs no timer',()=>{
    const stop=startIngestionSchedule({enabled:()=>false,run:async()=>{},schedule:()=>{throw Error('unexpected timer')},initialDelay:()=>0});
    stop();
  });
  test('one pending run, re-arm only after settlement, shutdown cancels next task',async()=>{
    const tasks:{fn:()=>void;delay:number;cancelled:boolean}[]=[];
    let calls=0,release!:()=>void;
    const hold=new Promise<void>(r=>{release=r});
    const stop=startIngestionSchedule({enabled:()=>true,run:async()=>{calls++;await hold;},schedule:(fn,delay)=>{
      const task={fn,delay,cancelled:false};tasks.push(task);return()=>{task.cancelled=true};
    },initialDelay:()=>20_000});
    expect(tasks).toHaveLength(1);expect(tasks[0]!.delay).toBe(10_000);
    tasks[0]!.fn();await tick();expect(calls).toBe(1);expect(tasks).toHaveLength(1);
    release();await tick();expect(tasks).toHaveLength(2);expect(tasks[1]!.delay).toBe(60_000);
    stop();expect(tasks[1]!.cancelled).toBe(true);
    tasks[1]!.fn();await tick();expect(calls).toBe(1);
  });
  test('a failure or runtime disable cannot create a retry storm',async()=>{
    let enabled=true,calls=0;
    const tasks:(()=>void)[]=[];
    const stop=startIngestionSchedule({enabled:()=>enabled,run:async()=>{calls++;throw Error('offline')},schedule:(fn)=>{tasks.push(fn);return()=>{}},initialDelay:()=>0});
    tasks[0]!();await tick();expect(calls).toBe(1);expect(tasks).toHaveLength(2);
    enabled=false;tasks[1]!();await tick();expect(calls).toBe(1);expect(tasks).toHaveLength(2);stop();
  });
});
