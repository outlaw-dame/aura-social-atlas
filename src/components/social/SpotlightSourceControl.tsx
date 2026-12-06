import {useState} from 'react';
import {useAtlasAuth} from './AuthState';
import {semanticJournalSessionEpoch} from '@/lib/semantic/session-fence';
import {canonicalDiscoverySelection,discoverySelectionKey,type DiscoverySelection} from '@/lib/ingestion-discovery-selection';
const recent:DiscoverySelection={kind:'recent'};
export const spotlightSelectionEnabled=()=>import.meta.env.VITE_ATLAS_INGESTION_SPOTLIGHT==='enabled'&&import.meta.env.VITE_ATLAS_INGESTION_SELECTION==='enabled';
/** Selection is explicit, per view/session, never an implicit follow or a
 * persisted preference. Draft input does not create a network request. */
export function useSpotlightSource(){
  const {user}=useAtlasAuth(),owner=user?.id,epoch=owner?semanticJournalSessionEpoch(owner):null;
  const [state,setState]=useState<{owner:string;epoch:number;selection:DiscoverySelection}|null>(null);
  const enabled=spotlightSelectionEnabled()&&!!owner&&epoch!==null;
  const selection=enabled&&state&&state.owner===owner&&state.epoch===epoch?state.selection:recent;
  return {enabled,selection,sessionKey:owner+':'+epoch,choose:(next:DiscoverySelection)=>{
    if(enabled&&owner&&epoch!==null)setState({owner,epoch,selection:next});
  }};
}
export function SpotlightSourceControl({source}:{source:ReturnType<typeof useSpotlightSource>}){
  return source.enabled?<SourceForm key={source.sessionKey+':'+discoverySelectionKey(source.selection)} source={source}/>:null;
}
function SourceForm({source}:{source:ReturnType<typeof useSpotlightSource>}){
  const [kind,setKind]=useState<DiscoverySelection['kind']>(source.selection.kind);
  const [value,setValue]=useState(source.selection.kind==='tag'?source.selection.tag:source.selection.kind==='instance'?source.selection.host:'');
  const [error,setError]=useState(false);
  return <form className="mb-4 flex flex-wrap items-end gap-2 text-sm" onSubmit={e=>{
    e.preventDefault();
    const input=value.trim().toLowerCase();
    const next=canonicalDiscoverySelection(kind==='recent'?{kind}:kind==='tag'?{kind,tag:input.replace(/^#/,'')}:{kind,host:input});
    setError(!next);if(next)source.choose(next);
  }}>
    <label className="flex flex-col gap-1">Story source
      <select className="rounded border bg-background p-1" value={kind} onChange={e=>{setKind(e.target.value as DiscoverySelection['kind']);setValue('');setError(false);}}>
        <option value="recent">Recent</option><option value="tag">Hashtag</option><option value="instance">Instance</option>
      </select>
    </label>
    {kind!=='recent'&&<label className="flex min-w-0 flex-1 flex-col gap-1">{kind==='tag'?'Hashtag':'Instance hostname'}
      <input className="min-w-0 rounded border bg-background p-1" type="text" value={value} maxLength={kind==='tag'?101:253}
        placeholder={kind==='tag'?'#gardening':'example.org'} autoCapitalize="none" autoComplete="off"
        onChange={e=>{setValue(e.target.value);setError(false);}} required aria-invalid={error}/>
    </label>}
    <button className="rounded border px-3 py-1" type="submit">Apply</button>
    {error&&<span role="alert" className="w-full text-destructive">Enter an exact hashtag or instance hostname (not a URL).</span>}
    <span className="w-full text-xs text-muted-foreground">Selected sources are limited to available public ingestion coverage. Browsing does not follow a source.</span>
  </form>;
}
