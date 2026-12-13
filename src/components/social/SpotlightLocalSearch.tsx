import {useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import type {SpotlightItem} from '@/lib/spotlight';
import {lexicalSpotlightIds,hybridSpotlightIds,selectSpotlightMatches,spotlightSearchTerm} from '@/lib/semantic/spotlight-hybrid';
import {semanticJournalSessionEpoch,semanticSessionCurrent} from '@/lib/semantic/session-fence';
import {localEmbed,localState} from '@/lib/semantic/local-embedder';
import {useAtlasAuth} from './AuthState';
import {useEngine,useLocalModel} from './useSemanticIndex';
type Props={items:readonly SpotlightItem[];children:(items:SpotlightItem[],searching:boolean)=>ReactNode;scope:string};
export function SpotlightLocalSearch(props:Props){
  if(import.meta.env.VITE_ATLAS_SPOTLIGHT_LOCAL_SEARCH!=='enabled')return <>{props.children([...props.items],false)}</>;
  return <Search key={props.scope} {...props}/>;
}
type Intent={term:string;meaning:boolean;items:readonly SpotlightItem[];owner:string;epoch:number};
function Search({items,children}:Props){
  const {user}=useAtlasAuth(),owner=user?.id,epoch=owner?semanticJournalSessionEpoch(owner):null;
  const engine=useEngine(),device=useLocalModel(),deviceReady=engine==='device'&&device.status==='ready';
  const [draft,setDraft]=useState(''),[meaning,setMeaning]=useState(false),[intent,setIntent]=useState<Intent|null>(null);
  const [result,setResult]=useState<{intent:Intent;ids:string[];dense:boolean}|null>(null);
  const [working,setWorking]=useState<Intent|null>(null);
  const active=intent&&owner===intent.owner&&epoch===intent.epoch&&semanticSessionCurrent(intent.owner,intent.epoch)?intent:null;
  const live=useRef<{items:readonly SpotlightItem[];intent:Intent|null;deviceReady:boolean}|null>(null);
  useLayoutEffect(()=>{live.current={items,intent:active,deviceReady};return()=>{live.current=null;};},[items,active,deviceReady]);
  useEffect(()=>{
    if(!active?.meaning||!deviceReady||active.items!==items)return;
    let retired=false;
    const current=()=>!retired&&live.current?.items===active.items&&live.current.intent===active&&live.current.deviceReady&&localState().status==='ready'&&semanticSessionCurrent(active.owner,active.epoch);
    if(!current())return;
    setWorking(active);
    void hybridSpotlightIds(active.items,active.term,current,localEmbed).then(answer=>{
      if(current()&&answer)setResult({intent:active,...answer});
    }).finally(()=>{if(!retired)setWorking(w=>w===active?null:w);});
    return()=>{retired=true;};
  },[active,items,deviceReady]);
  const lexical=useMemo(()=>active?lexicalSpotlightIds(items,active.term):[],[active,items]);
  const usable=active&&result?.intent===active&&active.items===items&&deviceReady;
  const matches=active?selectSpotlightMatches(items,usable?result.ids:lexical):[...items];
  return <>
    <form className="mb-4 flex flex-wrap items-end gap-2 text-sm" onSubmit={e=>{
      e.preventDefault();const term=spotlightSearchTerm(draft);
      if(!term||!owner||epoch===null||!semanticSessionCurrent(owner,epoch))return;
      setResult(null);setIntent({term,meaning:meaning&&deviceReady,items,owner,epoch});
    }}>
      <label className="flex min-w-0 flex-1 flex-col gap-1">Search current stories
        <input className="min-w-0 rounded border bg-background p-1" value={draft} maxLength={256} onChange={e=>setDraft(e.target.value)} type="search" required/>
      </label>
      {deviceReady&&<label className="flex items-center gap-1"><input type="checkbox" checked={meaning} onChange={e=>setMeaning(e.target.checked)}/> Include meaning (on device)</label>}
      <button className="rounded border px-3 py-1" type="submit">Search</button>
      {active&&<button className="rounded border px-3 py-1" type="button" onClick={()=>{setIntent(null);setResult(null);setDraft('');}}>Clear</button>}
      <span className="w-full text-xs text-muted-foreground">Searches up to 40 currently eligible stories, not the whole network.</span>
    </form>
    {active&&<p role="status" className="mb-2 text-xs text-muted-foreground">{working===active&&active.items===items?'Checking meaning on this device…':usable&&result.dense?'Keyword and meaning results.':active.meaning&&active.items!==items?'Stories changed; showing current keyword matches. Search again to include meaning.':'Keyword results.'} {!matches.length&&'No matching current stories.'}</p>}
    {children(matches,!!active)}
  </>;
}
