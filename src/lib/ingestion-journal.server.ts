/** Server-only rolling-snapshot journal reconciliation. Raw identity hashes
 * remain server-side: an unfiltered global delta is not viewer authorization.
 * The returned revision is only an invalidation hint, never an index-wide
 * coverage assertion, deletion proof, or permission to reuse content. */
const HASH=/^[a-f0-9]{64}$/;
const hash=(v:unknown):v is string=>typeof v==='string'&&HASH.test(v);
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const hashes=(v:unknown):v is string[]=>Array.isArray(v)&&v.length<=240&&v.every(hash)&&new Set(v).size===v.length;
export type JournalStep={state:'current'|'reset';revision:string}|{state:'delta';revision:string;changes:{add:string[];change:string[];remove:string[]}};
export function parseIngestionJournalStep(value:unknown,after:string|null):JournalStep|null{
  if(!record(value)||!hash(value.revision))return null;
  if(value.state==='current'||value.state==='reset'){
    if(Object.keys(value).length!==2)return null;
    if(value.state==='current'?(after!==value.revision):(after===value.revision))return null;
    return {state:value.state,revision:value.revision};
  }
  if(value.state!=='delta'||Object.keys(value).length!==4||!after||value.previous!==after||value.revision===after||!record(value.changes))return null;
  const {add,change,remove}=value.changes;
  if(Object.keys(value.changes).length!==3||!hashes(add)||!hashes(change)||!hashes(remove))return null;
  const all=[...add,...change,...remove];
  if(all.length>480||new Set(all).size!==all.length)return null;
  return {state:'delta',revision:value.revision,changes:{add,change,remove}};
}
export const MAX_JOURNAL_STEPS=4;
/** One coalesced sweep per process, not per owner. Never publish an
 * intermediate revision as the head. At most four successor reads followed
 * by one explicit current-head reset; malformed/failed reads fail closed.
 * No automatic retry of a failed RPC, no per-user journal cursor. */
export class IngestionJournalReader{
  private after:string|null=null;
  private pending:Promise<string|null>|null=null;
  constructor(private readonly read:(after:string|null)=>Promise<unknown>){}
  run():Promise<string|null>{
    if(this.pending)return this.pending;
    const task=this.reconcile().catch(()=>{this.after=null;return null;})
      .finally(()=>{if(this.pending===task)this.pending=null;});
    this.pending=task;
    return task;
  }
  private async reconcile():Promise<string|null>{
    let cursor=this.after;
    const seen=new Set<string>();
    if(cursor)seen.add(cursor);
    for(let n=0;n<MAX_JOURNAL_STEPS;n++){
      const step=parseIngestionJournalStep(await this.read(cursor),cursor);
      if(!step){this.after=null;return null;}
      if(step.state!=='delta'){this.after=step.revision;return step.revision;}
      if(seen.has(step.revision)){this.after=null;return null;}
      cursor=step.revision;seen.add(cursor);
    }
    // More history than this sweep's budget: reset to the authoritative
    // current head rather than skip intermediate revisions and claim replay.
    const reset=parseIngestionJournalStep(await this.read(null),null);
    this.after=reset?.state==='reset'?reset.revision:null;
    return this.after;
  }
}
