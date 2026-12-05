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
  const [{ingestionConfig},{ingestionConfigDigest},{supabaseAdmin}]=await Promise.all([
    import('./ingestion-sampler.server'),import('./ingestion-snapshot.server'),import('@/integrations/supabase/client.server'),
  ]);
  const config=ingestionConfig(process.env);
  if(!config)return null;
  const db=supabaseAdmin as unknown as {rpc(n:string,a:Record<string,unknown>):{abortSignal(signal:AbortSignal):PromiseLike<{data:unknown;error:unknown}>}};
  const {data,error}=await db.rpc(name,{p_config:await ingestionConfigDigest(config),...(name==='atlas_ingestion_change_after'?{p_after:after??null}:{})}).abortSignal(AbortSignal.timeout(2500));
  return error?null:data;
}
const reader=new IngestionRevisionReader(()=>readConfiguredRevisionRpc('atlas_ingestion_revision'));
const journal=new IngestionJournalReader(after=>readConfiguredRevisionRpc('atlas_ingestion_change_after',after));
export const readIngestionLiveRevision=()=>ingestionJournalEnabled()?journal.run():reader.run();
