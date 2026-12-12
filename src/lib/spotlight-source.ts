import {canonicalDiscoverySelection,discoverySelectionKey,type DiscoverySelection} from './ingestion-discovery-selection';
import {validJournalReceipt,journalDisplayDeadline} from './ingestion-journal-client';
import type {IngestionSpotlightResult} from './ingestion-spotlight';
/** Browser intent only: followed is not an individual configured relay. */
export type SpotlightSource=DiscoverySelection|{kind:'followed'};
export const spotlightSourceKey=(source:SpotlightSource)=>source.kind==='followed'?'followed':discoverySelectionKey(source);
export function canonicalSpotlightSource(raw:unknown,selected:boolean,followed:boolean):SpotlightSource|null{
  if(raw&&typeof raw==='object'&&!Array.isArray(raw)&&Object.keys(raw).length===1&&(raw as {kind?:unknown}).kind==='followed')return followed?{kind:'followed'}:null;
  const source=canonicalDiscoverySelection(raw);return source&&(source.kind==='recent'||selected)?source:null;
}
export function spotlightSourceIntent(source:SpotlightSource):{followed:true;selection?:never}|{selection:DiscoverySelection;followed?:never}{
  return source.kind==='followed'?{followed:true}:{selection:source};
}

/** A journal projection does not renew the original read time. Followed
 * content without a receipt has the same bounded ordinary-read lifetime;
 * a valid receipt may shorten, but never extend, that lifetime. */
export const FOLLOWED_READ_MAX_AGE_MS=120_000;
export function followedReadDeadline(result:IngestionSpotlightResult|undefined,updatedAt:number,now=Date.now()):number{
  if(result?.moderation!==true||!Number.isSafeInteger(updatedAt)||updatedAt<=0||updatedAt>now)return 0;
  const deadline=updatedAt+FOLLOWED_READ_MAX_AGE_MS;
  if(result.sync!==undefined)return validJournalReceipt(result.sync,now)?Math.min(deadline,journalDisplayDeadline(result)):0;
  return deadline;
}
