import {useMemo,useState} from 'react';
import {useAtlasAuth} from './AuthState';
import {semanticJournalSessionEpoch} from '@/lib/semantic/session-fence';
import {canonicalSpotlightSource,spotlightSourceKey,type SpotlightSource} from '@/lib/spotlight-source';
const recent:SpotlightSource={kind:'recent'};
export const spotlightSelectionEnabled=()=>import.meta.env.VITE_ATLAS_INGESTION_SPOTLIGHT==='enabled'&&import.meta.env.VITE_ATLAS_INGESTION_SELECTION==='enabled';
export const spotlightFollowedEnabled=()=>import.meta.env.VITE_ATLAS_INGESTION_SPOTLIGHT==='enabled'&&import.meta.env.VITE_ATLAS_INGESTION_FOLLOWED_FEED==='enabled';
export const spotlightFollowedIncrementEnabled=()=>spotlightFollowedEnabled()&&import.meta.env.VITE_ATLAS_INGESTION_FOLLOWED_INCREMENTAL==='enabled';
export const spotlightFollowedAppendEnabled=()=>spotlightFollowedIncrementEnabled()&&import.meta.env.VITE_ATLAS_INGESTION_FOLLOWED_APPEND==='enabled';
/** Selection is explicit, per view/session, never an implicit follow or a
 * persisted preference. Draft input does not create a network request. */
export function useSpotlightSource(){
  const {user}=useAtlasAuth(),owner=user?.id,epoch=owner?semanticJournalSessionEpoch(owner):null;
  const [state,setState]=useState<{owner:string;epoch:number;selection:SpotlightSource}|null>(null);
  const selectedEnabled=spotlightSelectionEnabled(),followedEnabled=spotlightFollowedEnabled();
  const enabled=(selectedEnabled||followedEnabled)&&!!owner&&epoch!==null;
  // Canonical parsing returns a new object. Keep the admitted intent stable
  // across ordinary rerenders so live reconciliation is not retired.
  const selection=useMemo(()=>enabled&&state&&state.owner===owner&&state.epoch===epoch?canonicalSpotlightSource(state.selection,selectedEnabled,followedEnabled)??recent:recent,[enabled,state,owner,epoch,selectedEnabled,followedEnabled]);
  return {enabled,selectedEnabled,followedEnabled,selection,sessionKey:owner+':'+epoch,choose:(next:SpotlightSource)=>{
    const valid=canonicalSpotlightSource(next,selectedEnabled,followedEnabled);
    if(valid&&enabled&&owner&&epoch!==null)setState({owner,epoch,selection:valid});
  }};
}
export function SpotlightSourceControl({source}:{source:ReturnType<typeof useSpotlightSource>}){
  return source.enabled?<SourceForm key={source.sessionKey+':'+spotlightSourceKey(source.selection)} source={source}/>:null;
}
function SourceForm({source}:{source:ReturnType<typeof useSpotlightSource>}){
  const [kind,setKind]=useState<SpotlightSource['kind']>(source.selection.kind);
  const [value,setValue]=useState(source.selection.kind==='tag'?source.selection.tag:source.selection.kind==='instance'?source.selection.host:'');
  const [error,setError]=useState(false);
  return <form className="mb-4 flex flex-wrap items-end gap-2 text-sm" onSubmit={e=>{
    e.preventDefault();
    const input=value.trim().toLowerCase();
    const next=canonicalSpotlightSource(kind==='recent'||kind==='followed'?{kind}:kind==='tag'?{kind,tag:input.replace(/^#/,'')}:{kind,host:input},source.selectedEnabled,source.followedEnabled);
    setError(!next);if(next)source.choose(next);
  }}>
    <label className="flex flex-col gap-1">Story source
      <select className="rounded border bg-background p-1" value={kind} onChange={e=>{setKind(e.target.value as SpotlightSource['kind']);setValue('');setError(false);}}>
        <option value="recent">Recent</option>{source.followedEnabled&&<option value="followed">Followed sources</option>}{source.selectedEnabled&&<><option value="tag">Hashtag</option><option value="instance">Instance</option></>}
      </select>
    </label>
    {(kind==='tag'||kind==='instance')&&<label className="flex min-w-0 flex-1 flex-col gap-1">{kind==='tag'?'Hashtag':'Instance hostname'}
      <input className="min-w-0 rounded border bg-background p-1" type="text" value={value} maxLength={kind==='tag'?101:253}
        placeholder={kind==='tag'?'#gardening':'example.org'} autoCapitalize="none" autoComplete="off"
        onChange={e=>{setValue(e.target.value);setError(false);}} required aria-invalid={error}/>
    </label>}
    <button className="rounded border px-3 py-1" type="submit">Apply</button>
    {error&&<span role="alert" className="w-full text-destructive">Enter an exact hashtag or instance hostname (not a URL).</span>}
    <span className="w-full text-xs text-muted-foreground">{kind==='followed'?'Samples public stories from the hashtags and instances you currently follow, where ingestion coverage is available.':'Selected sources are limited to available public ingestion coverage. Browsing does not follow a source.'}</span>
  </form>;
}
