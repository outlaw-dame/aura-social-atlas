/** Browser-only two-window model. A combined display is NOT a receipt.
 * The exact response identity owns ephemeral metadata; no disk serialization,
 * global owner map, or positive authorization inferred from a stream hint. */
import type {IngestionSpotlightResult} from './ingestion-spotlight';
import {journalIdentities,validJournalReceipt,journalDisplayDeadline,projectBrowserJournal,projectFollowedIncrement} from './ingestion-journal-client';
import {followedReadDeadline} from './spotlight-source';
type Window={result:IngestionSpotlightResult;readAt:number;deadline:number};
type WindowSet={scope:string;revision:string;windows:readonly Window[]};
const attached=new WeakMap<IngestionSpotlightResult,WindowSet>();
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const hash=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const empty=():IngestionSpotlightResult=>({items:[],moderation:null,coverageLimited:true});
function makeWindow(result:IngestionSpotlightResult,readAt:number,now:number,ceiling=Infinity):Window|null{
  if(result.moderation!==true||result.sourceUnavailable||!validJournalReceipt(result.sync,now)||!journalIdentities(result)?.size||
    result.items.some(x=>!x.identityHash||typeof x.item.id!=='string'||!x.item.id||typeof x.subject.id!=='string'||!x.subject.id))return null;
  const deadline=Math.min(followedReadDeadline(result,readAt,now),ceiling);
  return deadline>now?{result,readAt,deadline}:null;
}
/** At most two receipts, six identities, and 80 representations. No
 * ambiguous card/subject IDs, cross-window identity overlap or mixed head. */
function publish(windows:readonly Window[],now:number):IngestionSpotlightResult|null{
  if(!windows.length||windows.length>2)return null;
  const first=windows[0]!.result.sync;
  if(!first)return null;
  const ids=new Set<string>(),cards=new Set<string>(),subjects=new Set<string>(),receipts=new Set<string>();
  const items:IngestionSpotlightResult['items']=[];
  for(const window of windows){
    const checked=makeWindow(window.result,window.readAt,now,window.deadline),sync=window.result.sync;
    if(!checked||checked.deadline!==window.deadline||!sync||sync.scope!==first.scope||sync.revision!==first.revision||receipts.has(sync.receipt))return null;
    receipts.add(sync.receipt);
    const local=journalIdentities(window.result)!;
    for(const id of local){if(ids.has(id))return null;ids.add(id);}
    for(const entry of window.result.items){
      if(cards.has(entry.item.id)||subjects.has(entry.subject.id))return null;
      cards.add(entry.item.id);subjects.add(entry.subject.id);items.push(entry);
    }
  }
  if(ids.size>6||items.length>80)return null;
  const aggregate:IngestionSpotlightResult={items,moderation:true,coverageLimited:true};
  attached.set(aggregate,{scope:first.scope,revision:first.revision,windows:[...windows]});
  return aggregate;
}
/** Only for a direct authenticated atomic-append response. Old content is
 * first projected subtractively. New content has its OWN receipt expiry;
 * it still cannot move the original ordinary full-read deadline. */
export function projectFirstFollowedAppend(prior:IngestionSpotlightResult,answer:unknown,hint:string,readAt:number,now=Date.now()):IngestionSpotlightResult|null{
  if(attached.has(prior)||!hash(hint)||!record(answer)||Object.keys(answer).length!==4||answer.state!=='append'||answer.revision!==hint)return null;
  const originalDeadline=followedReadDeadline(prior,readAt,now);
  if(originalDeadline<=now)return null;
  const old=projectBrowserJournal(prior,answer.withdrawal,now);
  if(old.state!=='delta'||old.delta.revision!==hint)return null;
  // Validate the new-only page against ALL original identities. This helper's
  // replacement-specific deadline is not transferred to the independent new
  // receipt; its transport validation is reused, not its display projection.
  const validated=projectFollowedIncrement(prior,answer.addition,hint,now);
  if(!validated)return null;
  const addition=answer.addition as IngestionSpotlightResult;
  if(journalDisplayDeadline(addition)!==addition.sync?.expiresAt)return null;
  const previous=makeWindow(old.result,readAt,now,originalDeadline),next=makeWindow(addition,readAt,now);
  return previous&&next?publish([previous,next],now):null;
}
/** Ordered proof envelopes only. The aggregate never exposes a synthetic
 * receipt or a caller-provided identity list. Expired windows are excluded. */
export function followedWindowReceipts(result:IngestionSpotlightResult,now=Date.now()):{revision:string;receipts:readonly string[]}|null{
  const set=attached.get(result);
  if(!set||set.windows.some(w=>w.deadline<=now||!validJournalReceipt(w.result.sync,now)))return null;
  return {revision:set.revision,receipts:set.windows.map(w=>w.result.sync!.receipt)};
}
export function followedWindowNextExpiry(result:IngestionSpotlightResult):number|null{
  const set=attached.get(result);return set?Math.min(...set.windows.map(w=>w.deadline)):null;
}
/** Remove only expired independently authorized windows. This cannot add,
 * renew, restore, or persist anything. Unknown aggregate is not accepted. */
export function pruneFollowedWindows(result:IngestionSpotlightResult,now=Date.now()):IngestionSpotlightResult|null{
  const set=attached.get(result);if(!set)return null;
  const remaining=set.windows.filter(w=>w.deadline>now&&validJournalReceipt(w.result.sync,now));
  if(remaining.length===set.windows.length)return result;
  return remaining.length?publish(remaining,now)??empty():empty();
}
/** The exact aggregate is replaced atomically only when EVERY live receipt
 * has a coherent withdrawal projection. No partial result on a reset. */
export function projectFollowedWindowBatch(prior:IngestionSpotlightResult,answer:unknown,hint:string,now=Date.now()):IngestionSpotlightResult|null{
  const set=attached.get(prior);
  if(!set||!hash(hint)||hint===set.revision||!record(answer)||Object.keys(answer).length!==3||answer.state!=='batch'||answer.revision!==hint||
    !Array.isArray(answer.windows)||answer.windows.length!==set.windows.length||set.windows.some(w=>w.deadline<=now))return null;
  const windows:Window[]=[];
  for(let i=0;i<set.windows.length;i++){
    const w=set.windows[i]!,projected=projectBrowserJournal(w.result,answer.windows[i],now);
    if(projected.state!=='delta'||projected.delta.revision!==hint)return null;
    const next=makeWindow(projected.result,w.readAt,now,w.deadline);
    if(!next)return null;windows.push(next);
  }
  return publish(windows,now);
}
