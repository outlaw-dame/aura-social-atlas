import {useState} from 'react';
import {useAtlasAuth} from './AuthState';
import {useCuratedSpotlight} from './useCuratedSpotlight';
import {spotlightFollowedEnabled} from './SpotlightSourceControl';
import {semanticJournalSessionEpoch,semanticSessionCurrent} from '@/lib/semantic/session-fence';
import {forYouIndexedLaneEligible,forYouStoryState} from '@/lib/for-you-indexed-lane';
import type {SpotlightSource} from '@/lib/spotlight-source';
import type {FeedLatencySurface} from '@/lib/feed-latency';
const FOLLOWED:SpotlightSource={kind:'followed'};
type Props={visible:boolean;nativeReady:boolean;surface:Extract<FeedLatencySurface,'spotlight-desktop'|'spotlight-mobile'>};
/** Optional public stories, not a replacement for native For You posts.
 * Same existing followed query, receipt, stream controller, and two strict
 * screening passes. No new server function, grant, query family or disk copy. */
export function ForYouFollowedStories({visible,nativeReady,surface}:Props){
  const {user}=useAtlasAuth(),owner=user?.id,epoch=owner?semanticJournalSessionEpoch(owner):null;
  const enabled=spotlightFollowedEnabled()&&import.meta.env.VITE_ATLAS_INGESTION_FORYOU==='enabled';
  if(!forYouIndexedLaneEligible({enabled,visible,nativeReady,owner,epoch})||!owner||epoch===null||!semanticSessionCurrent(owner,epoch))return null;
  return <Lane key={owner+':'+epoch} surface={surface}/>;
}
function Lane({surface}:Pick<Props,'surface'>){
  const [open,setOpen]=useState(false);
  return <section className="my-4 rounded-lg border p-3" aria-label="Followed-source stories">
    <button className="text-sm font-medium" type="button" aria-expanded={open} onClick={()=>setOpen(v=>!v)}>{open?'Hide':'Explore'} followed-source stories</button>
    {open&&<Stories surface={surface}/>}
  </section>;
}
function Stories({surface}:Pick<Props,'surface'>){
  const {items,loading,unavailable,checking,screeningUnavailable,sourcesUnavailable,coverageLimited,refresh}=useCuratedSpotlight(FOLLOWED,{surface,visible:true});
  const state=forYouStoryState({loading,checking,unavailable,screeningUnavailable,sourcesUnavailable,count:items.length});
  return <div className="mt-3 space-y-3">
    <p className="text-xs text-muted-foreground">Public stories sampled from hashtags and instances you currently follow. Separate from your native feed.</p>
    {state==='checking'?<p role="status" className="text-sm">Checking followed sources…</p>
    :state==='unavailable'?<p role="status" className="text-sm">Followed-source stories are temporarily unavailable. <button type="button" className="underline" onClick={refresh}>Retry</button></p>
    :state==='empty'?<p role="status" className="text-sm">No eligible stories in the current sample. <button type="button" className="underline" onClick={refresh}>Retry</button></p>
    :<>{items.slice(0,6).map(item=><article key={item.id} className="border-t pt-2">
      <a href={item.url} target="_blank" rel="noopener noreferrer" className="font-medium break-words">{item.title}</a>
      {item.description&&<p className="text-sm text-muted-foreground break-words">{item.description}</p>}
      <p className="text-xs text-muted-foreground">{item.provider}</p>
    </article>)}
    {(coverageLimited||sourcesUnavailable)&&<p className="text-xs text-muted-foreground">Current followed-source coverage is limited.</p>}</>}
  </div>;
}
