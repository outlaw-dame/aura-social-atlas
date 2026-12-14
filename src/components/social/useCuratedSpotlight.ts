import {createReadRecovery,spotlightReadDegraded} from '@/lib/fedizen-read-recovery';
import { useEffect,useMemo } from 'react';
import {useFeedLatencyProbe} from './useFeedLatencyProbe';
import type {FeedLatencySurface} from '@/lib/feed-latency';
import { useQuery,useQueryClient } from '@tanstack/react-query';
import {captureFullDiscoveryRead,attachFullDiscoveryRead,seedScreenedDiscoveryRead} from './discovery-checkpoint-seed';
import { useServerFn } from '@tanstack/react-start';
import { useAtlasAuth } from './AuthState';
import { useStrictSpotlightFilters } from './useIntelligence';
import { useSpotlightOrder } from './useSpotlightOrder';
import { orderClearedSpotlight, type SpotlightOrder } from '@/lib/semantic/spotlight-order';
import { useHiddenAccounts } from './useVisibleItems';
import { getSpotlight, getSpotlightTrends, getViewerSpotlight, getViewerIngestionSpotlight,getViewerIngestionJournal,getViewerIngestionJournalBatch,getViewerIngestionFollowedAppend } from '@/lib/spotlight.functions';
import type { SpotlightItem } from '@/lib/spotlight';
import type {IngestionSpotlightResult} from '@/lib/ingestion-spotlight';
import {spotlightSourceKey,spotlightSourceIntent,followedReadDeadline,type SpotlightSource} from '@/lib/spotlight-source';
import {semanticJournalSessionEpoch,semanticSessionCurrent} from '@/lib/semantic/session-fence';
import {followedWindowNextExpiry,pruneFollowedWindows} from '@/lib/ingestion-followed-windows';
import {spotlightSelectionEnabled,spotlightFollowedEnabled,spotlightFollowedIncrementEnabled,spotlightFollowedAppendEnabled} from './SpotlightSourceControl';
import {createIngestionReconciler} from './ingestion-reconciliation';
import {startFollowedRefresh} from './followed-refresh';
import {registerSelectedDiscovery,selectedDiscoveryQueryKey} from './selected-discovery-reconciliation';
import {observedDiscoveryPosition} from './discovery-journal-fence';
import { selectModeratedSpotlight, spotlightFilterPost, spotlightInitialLoading } from '@/lib/spotlight-curation';

/** Public candidates and owner-bound samples are screened against the shared
 * owner policy query. No public cache may contain a user policy or bearer.
 * Moderator failure means zero cards; optional source failure need not. */
const spotlightRecovery=createReadRecovery([30_000,60_000,120_000],120_000,true);
export function useCuratedSpotlight(selection:SpotlightSource={kind:'recent'},diagnostics?:{surface:FeedLatencySurface;visible:boolean}): {
  items: SpotlightItem[];
  loading: boolean;
  unavailable: boolean;
  checking: boolean;
  screeningUnavailable: boolean;
  sourcesUnavailable: boolean;
  coverageLimited: boolean;
  refresh: () => void;
  retryModeration:()=>void;
  order: SpotlightOrder;
  setOrder: (value:SpotlightOrder)=>void;
} {
  const { user } = useAtlasAuth();
  const qc=useQueryClient();
  const viewerFn = useServerFn(getViewerSpotlight);
  const ingestionFn = useServerFn(getViewerIngestionSpotlight);
  const journalFn=useServerFn(getViewerIngestionJournal);
  const appendFn=useServerFn(getViewerIngestionFollowedAppend),batchFn=useServerFn(getViewerIngestionJournalBatch);
  const identity = user?.id;
  const active=diagnostics?.visible!==false;
  const selected=selection.kind!=='recent',followed=selection.kind==='followed';
  const incremental=followed&&spotlightFollowedIncrementEnabled(),append=followed&&spotlightFollowedAppendEnabled();
  const epoch=identity?semanticJournalSessionEpoch(identity):null;
  const selectedKey=useMemo(()=>selectedDiscoveryQueryKey(identity,selection,epoch),[identity,spotlightSourceKey(selection),epoch]);
  const {order,setOrder}=useSpotlightOrder(identity);
  // Share the existing owner query with Articles, Voices and relay discovery.
  // Public candidates do not need to wait for personalized timeline enrichment.
  const owner = useHiddenAccounts(active);

  const shared = useQuery({
    queryKey: ['spotlight'],
    queryFn: () => getSpotlight(),
    enabled: active&&!!identity&&!selected,
    staleTime: 5 * 60_000,
  });
  const trends = useQuery({
    queryKey: ['spotlight-trends'],
    queryFn: () => getSpotlightTrends(),
    enabled: active&&!!identity&&!selected,
    // Fedizen caches trending links much longer than its personalized feed.
    // This optional source must never block local articles or owner policy.
    staleTime: 10 * 60_000,
    refetchInterval: 10 * 60_000,
    refetchOnWindowFocus: false,
  });
  const viewer = useQuery({
    queryKey: ['spotlight-viewer', identity],
    queryFn: () => {
      if (!identity) throw new Error('No active Atlas session');
      return viewerFn({ data: { expectedAtlasUserId: identity } });
    },
    enabled: active&&!!identity&&!selected, staleTime:q=>spotlightReadDegraded(q.state)?0:30_000, retry:false,
    refetchOnWindowFocus:'always',refetchOnReconnect:true,refetchInterval:q=>spotlightRecovery(q,spotlightReadDegraded(q.state)),refetchIntervalInBackground:false,
  });

  // Use only the current owner's successful policy read. Viewer sampling
  // may be slower or fail; its own authorization boundary stays intact.
  const policy = owner.status === 'ready' ? owner.policy : undefined;
  const ingestionEnabled = active&&import.meta.env.VITE_ATLAS_INGESTION_SPOTLIGHT === 'enabled' && !!identity && policy?.domainCoverage === 'complete'&&(!selected||((followed?spotlightFollowedEnabled():spotlightSelectionEnabled())&&epoch!==null));
  const ingestion = useQuery({
    queryKey: selected?selectedKey:['spotlight-viewer', identity, 'ingestion'],
    queryFn: async ({signal}):Promise<IngestionSpotlightResult> => {
      if (!identity) throw new Error('No active Atlas session');
      if(selected){
        if(!ingestionEnabled||epoch===null||!semanticSessionCurrent(identity,epoch)||signal.aborted)throw Error('Discovery selection retired');
        const before=followed?observedDiscoveryPosition(qc,identity):undefined;
        const capture=await captureFullDiscoveryRead(qc,identity,signal,undefined,'selected',selectedKey);
        if(!semanticSessionCurrent(identity,epoch)||signal.aborted)throw Error('Discovery selection retired');
        const result=await ingestionFn({data:{expectedAtlasUserId:identity,...spotlightSourceIntent(selection)}});
        if(!semanticSessionCurrent(identity,epoch)||signal.aborted)throw Error('Discovery selection retired');
        if(followed){
          const after=observedDiscoveryPosition(qc,identity);
          // A newer observed revision during a full read cannot be used
          // to seed or publish an older/unbound followed result.
          if(after!==before&&(!after||result.sync?.revision!==after.revision))return {items:[],moderation:null,sourceUnavailable:true};
        }
        attachFullDiscoveryRead(result,capture);
        return result;
      }
      const capture=await captureFullDiscoveryRead(qc,identity,signal);
      const result=await ingestionFn({data:{expectedAtlasUserId:identity}});
      attachFullDiscoveryRead(result,capture);
      return result;
    },
    // The ephemeral proof belongs to this exact full response, not an equal
    // object reconstructed by structural sharing or a journal projection.
    structuralSharing:false,
    enabled: ingestionEnabled, staleTime: 120_000, gcTime:selected?0:5*60_000, retry:false,
    refetchInterval:followed?false:120_000, refetchIntervalInBackground:false, refetchOnWindowFocus:false,
  });
  useEffect(()=>{
    if(!selected||!identity||epoch===null||!ingestionEnabled)return;
    const current=()=>semanticSessionCurrent(identity,epoch)&&(!followed||spotlightFollowedEnabled())&&qc.getQueryCache().find({queryKey:selectedKey,exact:true})?.isActive()===true;
    const controller=createIngestionReconciler(qc,identity,Date.now,{
      queryKey:selectedKey,checkpointSlot:'selected',current,withdrawUnproven:followed,
      positionCurrent:(revision,position)=>{const v=observedDiscoveryPosition(qc,identity);return v?.revision===revision&&v.position.hub===position.hub&&v.position.offset===position.offset;},
      read:receipt=>journalFn({data:{expectedAtlasUserId:identity,receipt,...spotlightSourceIntent(selection)}}),
      incrementalRead:incremental?receipt=>ingestionFn({data:{expectedAtlasUserId:identity,followed:true,incrementalReceipt:receipt}}):undefined,
      appendRead:append?receipt=>appendFn({data:{expectedAtlasUserId:identity,followed:true,receipt}}):undefined,
      batchRead:append?receipts=>batchFn({data:{expectedAtlasUserId:identity,followed:true,receipts}}):undefined,
    });
    return registerSelectedDiscovery(qc,identity,current,controller);
  },[qc,identity,epoch,selected,followed,selectedKey,selection,ingestionEnabled,journalFn,incremental,ingestionFn,append,appendFn,batchFn]);
  // Replace (not supplement) the observer interval for Followed. Cache-only
  // journal/expiry writes cannot restart this absolute network-read deadline.
  useEffect(()=>{
    if(!followed||!identity||epoch===null||!ingestionEnabled)return;
    return startFollowedRefresh(qc,selectedKey,()=>semanticSessionCurrent(identity,epoch)&&spotlightFollowedEnabled());
  },[qc,identity,epoch,followed,ingestionEnabled,selectedKey]);
  // Retire exactly the captured followed result at its original deadline.
  // No extra polling or fetch; normal cadence/explicit refresh can replace it.
  useEffect(()=>{
    if(!followed||!identity||epoch===null||!ingestionEnabled||ingestion.data?.moderation!==true)return;
    const prior=ingestion.data,updatedAt=ingestion.dataUpdatedAt;
    const deadline=Math.min(followedReadDeadline(prior,updatedAt),followedWindowNextExpiry(prior)??Infinity);
    const expire=()=>{
      if(Date.now()<deadline||!semanticSessionCurrent(identity,epoch)||qc.getQueryData(selectedKey)!==prior||qc.getQueryState(selectedKey)?.dataUpdatedAt!==updatedAt)return;
      const pruned=pruneFollowedWindows(prior,Date.now());
      qc.setQueryData(selectedKey,pruned&&pruned!==prior?pruned:{items:[],moderation:null,coverageLimited:true},{updatedAt});
      void qc.invalidateQueries({queryKey:selectedKey,exact:true,refetchType:'none'},{cancelRefetch:false});
    };
    const timer=setTimeout(expire,Math.max(0,deadline-Date.now()));
    // Background timers may be suspended; retire before showing old content
    // on return to the tab, even without a stream event.
    if(typeof document!=='undefined')document.addEventListener('visibilitychange',expire);
    return ()=>{clearTimeout(timer);if(typeof document!=='undefined')document.removeEventListener('visibilitychange',expire);};
  },[qc,identity,epoch,followed,ingestionEnabled,ingestion.data,ingestion.dataUpdatedAt,selectedKey]);
  // A suspended tab's timer may be late. Screen only the currently live
  // window subset even before the exact-query expiry write executes.
  const display=followed&&ingestion.data?pruneFollowedWindows(ingestion.data)??ingestion.data:ingestion.data;
  const followedFresh=!followed||followedReadDeadline(display,ingestion.dataUpdatedAt)>Date.now();
  const ingestionEntries=useMemo(()=>ingestionEnabled && followedFresh && !ingestion.isError && display?.moderation ? display.items : [],[ingestionEnabled,followedFresh,ingestion.isError,display]);
  const ingestionSubjects=useMemo(()=>ingestionEntries.map(e=>e.subject),[ingestionEntries]);
  const ingestionScreen=useStrictSpotlightFilters(ingestionSubjects,ingestionEnabled);
  const ingestionItems=useMemo(()=>ingestionEntries.filter(e=>ingestionScreen.cleared.has(e.subject.id)).map(e=>e.item),[ingestionEntries,ingestionScreen.cleared]);
  const candidates = useMemo(() => {
    if (!active || !identity || !policy) return [];
    if(selected)return selectModeratedSpotlight([],ingestionItems,policy);
    const base = [...(trends.data?.items ?? []), ...(shared.data?.items ?? [])];
    return selectModeratedSpotlight(base, [...(!viewer.isError && viewer.data?.moderation ? viewer.data.items : []), ...ingestionItems], policy);
  }, [active,identity, policy, trends.data, shared.data, viewer.data, viewer.isError, ingestionItems,selected]);
  const filterable = useMemo(() => candidates.map(spotlightFilterPost), [candidates]);
  const screening = useStrictSpotlightFilters(filterable,active);
  const items = useMemo(() => {
    const counts=new Map<string,number>();for(const item of candidates)counts.set(item.id,(counts.get(item.id)??0)+1);
    const cleared=candidates.filter(item=>counts.get(item.id)===1&&screening.cleared.has(item.id));
    return orderClearedSpotlight(cleared,order);
  }, [candidates, screening.cleared,order]);
  useEffect(()=>{
    if(!identity||!ingestionEnabled||ingestion.isError||ingestion.isFetching||!ingestion.data||
      !ingestionScreen.policyReady||!screening.policyReady||ingestionScreen.checking||screening.checking||
      ingestionScreen.unavailable||screening.unavailable)return;
    void seedScreenedDiscoveryRead(qc,identity,ingestion.data,items,ingestionScreen,screening).catch(()=>undefined);
  },[qc,identity,ingestionEnabled,ingestion.isError,ingestion.isFetching,ingestion.data,items,ingestionScreen,screening,selected]);
  const unavailable = !identity || owner.status === 'unavailable' || (owner.status === 'ready' && !policy);
  useFeedLatencyProbe({surface:diagnostics?.surface??'spotlight-desktop',scope:identity?JSON.stringify([identity,epoch,spotlightSourceKey(selection)]):undefined,active:!!identity&&diagnostics?.visible===true,
    ready:!unavailable&&owner.status==='ready'&&(selected?ingestionEnabled&&ingestion.data?.moderation===true:!!viewer.data?.moderation&&!!shared.data),committed:!unavailable&&items.length>0});
  return {
    items,order,setOrder,
    // Initial owner policy and public Articles may be essential, but trending
    // is strictly optional and can be absent/slow without prolonging loading.
    loading: selected?!!identity&&!unavailable&&!items.length&&(owner.status==='checking'||ingestionEnabled&&ingestion.isPending):spotlightInitialLoading({
      signedIn: !!identity, hasItems: items.length > 0, moderationUnavailable: unavailable,
      viewerPending: owner.status === 'checking' || (!viewer.data && viewer.isPending),
      articlesPending: !shared.data && shared.isPending,
    }),
    unavailable,
    sourcesUnavailable: selected?!!(!ingestionEnabled||ingestion.isError||ingestion.data?.sourceUnavailable||(ingestion.data&&!ingestion.data.moderation)):!!(viewer.isError || (viewer.data && !viewer.data.moderation) || shared.isError || shared.data?.sourceUnavailable || trends.isError || viewer.data?.sourceUnavailable || (ingestionEnabled&&(ingestion.isError||ingestion.data?.sourceUnavailable))),
    coverageLimited: policy?.domainCoverage === 'unavailable'||(ingestionEnabled&&ingestion.data?.coverageLimited===true),
    refresh: () => { if(!active)return;owner.retry(); if(!selected){void viewer.refetch({cancelRefetch:false});void shared.refetch({cancelRefetch:false});void trends.refetch({cancelRefetch:false});} if (ingestionEnabled) void ingestion.refetch({cancelRefetch:false}); },
    retryModeration:()=>{if(active)owner.retry();},
    checking: screening.checking && !items.length,
    screeningUnavailable: screening.unavailable && !items.length,
  };
}
