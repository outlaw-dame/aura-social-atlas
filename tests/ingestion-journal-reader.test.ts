import {describe,expect,test} from 'bun:test';
import {IngestionJournalReader,MAX_JOURNAL_STEPS} from '../src/lib/ingestion-journal.server';
const h=(n:number)=>n.toString(16).padStart(64,'0');
const reset=(n:number)=>({state:'reset',revision:h(n)});
const current=(n:number)=>({state:'current',revision:h(n)});
const delta=(a:number,b:number)=>({state:'delta',previous:h(a),revision:h(b),changes:{add:[h(99)],change:[],remove:[]}});
describe('server-only ingestion journal head',()=>{
  test('initial reset and exact replay return only a confirmed current revision',async()=>{
    const answers=[reset(1),delta(1,2),delta(2,3),current(3)];
    const calls:(string|null)[]=[];
    const reader=new IngestionJournalReader(async after=>{calls.push(after);return answers.shift();});
    expect(await reader.run()).toBe(h(1));
    expect(await reader.run()).toBe(h(3));
    expect(calls).toEqual([null,h(1),h(2),h(3)]);
  });
  test('coalesces concurrent sweeps, then allows a fresh read',async()=>{
    let release!:(v:unknown)=>void,calls=0;
    const reader=new IngestionJournalReader(()=>{calls++;return new Promise(r=>{release=r;});});
    const a=reader.run(),b=reader.run();expect(a).toBe(b);expect(calls).toBe(1);
    release(reset(1));expect(await a).toBe(h(1));
    const c=reader.run();expect(calls).toBe(2);release(current(1));expect(await c).toBe(h(1));
  });
  test('bounded backlog uses explicit reset, never publishes intermediate head',async()=>{
    const calls:(string|null)[]=[];let first=true;
    const reader=new IngestionJournalReader(async after=>{
      calls.push(after);
      if(after===null){if(first){first=false;return reset(1);}return reset(20);}
      const n=parseInt(after,16);return delta(n,n+1);
    });
    expect(await reader.run()).toBe(h(1));calls.length=0;
    expect(await reader.run()).toBe(h(20));expect(calls).toHaveLength(MAX_JOURNAL_STEPS+1);
    expect(calls.at(-1)).toBeNull();
  });
  test('expired predecessor resets directly to current',async()=>{
    const answers=[reset(1),reset(20)];
    const reader=new IngestionJournalReader(async()=>answers.shift());
    expect(await reader.run()).toBe(h(1));expect(await reader.run()).toBe(h(20));
  });
  test('malformed, ambiguous, cyclic or failed replay fails closed and resets next sweep',async()=>{
    for(const bad of [
      delta(9,2),delta(1,1),{...delta(1,2),changes:{add:[h(9)],change:[h(9)],remove:[]}},
      {...delta(1,2),changes:{add:Array.from({length:241},(_,i)=>h(i+10)),change:[],remove:[]}},
      {...delta(1,2),extra:'unexpected'},current(2),null,
    ]){
      const calls:(string|null)[]=[];const answers=[reset(1),bad,reset(3)];
      const reader=new IngestionJournalReader(async after=>{calls.push(after);return answers.shift();});
      expect(await reader.run()).toBe(h(1));expect(await reader.run()).toBeNull();
      expect(await reader.run()).toBe(h(3));expect(calls).toEqual([null,h(1),null]);
    }
    const cyclic=[reset(1),delta(1,2),delta(2,1)];
    const reader=new IngestionJournalReader(async()=>cyclic.shift());
    expect(await reader.run()).toBe(h(1));expect(await reader.run()).toBeNull();
    let calls=0;expect(await new IngestionJournalReader(async()=>{calls++;throw Error('offline');}).run()).toBeNull();expect(calls).toBe(1);
  });
});
