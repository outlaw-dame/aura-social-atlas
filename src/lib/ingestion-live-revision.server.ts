import {IngestionJournalReader} from './ingestion-journal.server';
const REVISION=/^[a-f0-9]{64}$/;
export const ingestionLiveEnabled=()=>process.env.ATLAS_INGESTION_LIVE==='verified'&&
  process.env.ATLAS_INGESTION_SNAPSHOT==='verified'&&
  process.env.ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS==='verified'&&
  process.env.ATLAS_FEDIZEN_SHARED_BUDGET==='verified';

/** One bounded revision read per process, no provider calls and no content.
 * Null means unavailable/expired; never a positive authorization decision. */
export class IngestionRevisionReader {
  private pending:Promise<string|null>|null=null;
  constructor(private readonly read:()=>Promise<unknown>){}
  run():Promise<string|null>{
    if(this.pending)return this.pending;
    const p=Promise.resolve().then(this.read).then(v=>typeof v==='string'&&REVISION.test(v)?v:null,()=>null)
      .finally(()=>{if(this.pending===p)this.pending=null;});
    this.pending=p;return p;
  }
}
export const ingestionJournalEnabled=()=>ingestionLiveEnabled()&&process.env.ATLAS_INGESTION_JOURNAL==='verified';
async function readConfiguredRevisionRpc(name:'atlas_ingestion_revision'|'atlas_ingestion_change_after',after?:string|null):Promise<unknown>{
  if(!ingestionLiveEnabled()||(name==='atlas_ingestion_change_after'&&!ingestionJournalEnabled()))return null;
  const [{ingestionConfig},{ingestionConfigDigest}]=await Promise.all([
    import('./ingestion-sampler.server'),import('./ingestion-snapshot.server'),
  ]);
  const config=ingestionConfig(process.env);
  if(!config)return null;
  return readRevisionRpc(name,await ingestionConfigDigest(config),after);
}
async function readRevisionRpc(name:'atlas_ingestion_revision'|'atlas_ingestion_change_after',config:string,after?:string|null):Promise<unknown>{
  const {supabaseAdmin}=await import('@/integrations/supabase/client.server');
  const db=supabaseAdmin as unknown as {rpc(n:string,a:Record<string,unknown>):{abortSignal(signal:AbortSignal):PromiseLike<{data:unknown;error:unknown}>}};
  const {data,error}=await db.rpc(name,{p_config:config,...(name==='atlas_ingestion_change_after'?{p_after:after??null}:{})}).abortSignal(AbortSignal.timeout(2500));
  return error?null:data;
}
/** Direct committed revision read for issuance; never the coalesced process
 * live-hint reader, whose in-flight response may predate hydration. */
export async function readCommittedIngestionRevision(config:string):Promise<string|null>{
  if(!ingestionJournalEnabled()||!REVISION.test(config))return null;
  try{const value=await readRevisionRpc('atlas_ingestion_revision',config);return typeof value==='string'&&REVISION.test(value)?value:null;}catch{return null;}
}
/** Internal only. The caller must verify the owner-bound receipt and current
 * grant/policy before accessing this unfiltered journal. Never a client RPC. */
export async function readIngestionJournalAfter(config:string,after:string):Promise<unknown>{
  if(!ingestionJournalEnabled()||!REVISION.test(config)||!REVISION.test(after))return null;
  try{return await readRevisionRpc('atlas_ingestion_change_after',config,after);}catch{return null;}
}
const reader=new IngestionRevisionReader(()=>readConfiguredRevisionRpc('atlas_ingestion_revision'));
const journal=new IngestionJournalReader(after=>readConfiguredRevisionRpc('atlas_ingestion_change_after',after));
export const readIngestionLiveRevision=()=>ingestionJournalEnabled()?journal.run():reader.run();
