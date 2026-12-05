import type {QueryClient} from '@tanstack/react-query';
const REVISION=/^[a-f0-9]{64}$/;
export const INGESTION_REFRESH_MS=120_000;
export function ingestionRevision(value:unknown):string|null|undefined{
  return value===null?null:typeof value==='string'&&REVISION.test(value)?value:undefined;
}
/** Owner-specific cache only. A replayed hint cannot grant access or create a
 * query. Positive hints mark existing data stale, and active queries may
 * refetch at their existing bounded cadence. Expiration withdraws immediately. */
export function createIngestionReconciler(qc:QueryClient,owner:string,now=Date.now){
  const queryKey=['spotlight-viewer',owner,'ingestion'] as const;
  let last:string|null|undefined, nextAt=0, stopped=false;
  return {
    async receive(value:unknown){
      const revision=ingestionRevision(value);
      if(stopped||revision===undefined||revision===last)return;
      last=revision;
      if(revision===null){
        await qc.cancelQueries({queryKey});
        // A newer positive hint is not proof that the cached content was
        // reauthorized. Always finish withdrawal unless this owner retired.
        if(stopped)return;
        qc.setQueriesData({queryKey},{items:[],moderation:null});
        await qc.invalidateQueries({queryKey,refetchType:'none'});
        return;
      }
      const state=qc.getQueryState(queryKey);
      if(!state)return;
      const time=now();
      const due=state.fetchStatus==='idle'&&time>=nextAt&&time-state.dataUpdatedAt>=INGESTION_REFRESH_MS;
      if(due)nextAt=time+INGESTION_REFRESH_MS;
      await qc.invalidateQueries({queryKey,refetchType:due?'active':'none'},{cancelRefetch:false});
    },
    stop(){stopped=true;},
  };
}
