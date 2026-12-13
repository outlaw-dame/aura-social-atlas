/** Explicit optional lane: never fetch while native For You is loading,
 * a device copy is unchecked, another dock tab is active, or the gate is off. */
export function forYouIndexedLaneEligible(input:{enabled:boolean;visible:boolean;nativeReady:boolean;owner:string|undefined;epoch:number|null}):boolean{
  return input.enabled&&input.visible&&input.nativeReady&&!!input.owner&&input.epoch!==null;
}

/** UX admission only, never owner authorization. A checked successful
 * native response can be reused on a fresh-cache remount. A pending first
 * revalidation takes priority; the optional endpoint still independently
 * verifies owner, moderation and source authority. */
export function nativeForYouLaneReady(q:{isSuccess:boolean;isFetching:boolean;isFetchedAfterMount:boolean;dataUpdatedAt:number;data?:{error?:unknown;kept?:true}}):boolean{
  return q.isSuccess&&Number.isFinite(q.dataUpdatedAt)&&q.dataUpdatedAt>0&&!!q.data&&!q.data.error&&!q.data.kept&&(!q.isFetching||q.isFetchedAfterMount);
}

/** Mandatory policy/screening failures block; optional source failures only
 * explain an empty result. Independently cleared stories remain visible. */
export function forYouStoryState(input:{loading:boolean;checking:boolean;unavailable:boolean;screeningUnavailable:boolean;sourcesUnavailable:boolean;count:number}):'checking'|'unavailable'|'empty'|'stories'{
  if(input.loading||input.checking)return 'checking';
  if(input.unavailable||input.screeningUnavailable)return 'unavailable';
  if(input.count>0)return 'stories';
  return input.sourcesUnavailable?'unavailable':'empty';
}
