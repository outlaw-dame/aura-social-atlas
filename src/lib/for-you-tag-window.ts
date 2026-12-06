/** Bounded native For You tag selection. The provider already supports
 * followed_tags?limit=200. Keep exactly the existing four timeline reads,
 * but do not permanently starve tags outside the first four or first 20. */
export const FOR_YOU_MAX_FOLLOWED_TAGS=200;
export const FOR_YOU_TAG_READS=4;
export const FOR_YOU_TAG_SLOT_MS=120_000;
export type ForYouTagCoverage={known:number;sampled:number;limited:boolean};
export type ForYouTagWindow={tags:string[];coverage:ForYouTagCoverage};
const TAG=/^[\p{L}\p{N}_]{1,100}$/u;
const empty=(limited:boolean):ForYouTagWindow=>({tags:[],coverage:{known:0,sampled:0,limited}});
/** A stable owner-specific ring over canonical distinct tags. With a stable
 * returned set, consecutive two-minute slots cover it in ceil(n/4) slots.
 * No background polling, per-owner cursor store, or extra provider reads.
 * Irregular visits are sampling, not a guaranteed exhaustive crawl. */
export function planForYouTagWindow(rows:unknown,owner:string,now:number,hasMore=false):ForYouTagWindow{
  if(!Array.isArray(rows)||rows.length>FOR_YOU_MAX_FOLLOWED_TAGS||typeof owner!=='string'||!owner||owner.length>64||
     !Number.isSafeInteger(now)||now<0)return empty(true);
  const byKey=new Map<string,string>();
  let limited=hasMore||rows.length===FOR_YOU_MAX_FOLLOWED_TAGS;
  for(const row of rows){
    const name=row&&typeof row==='object'&&!Array.isArray(row)?(row as Record<string,unknown>).name:undefined;
    if(typeof name!=='string'||name.length>201){limited=true;continue;}
    const tag=name.replace(/^#/,'').normalize('NFC');
    if(!TAG.test(tag)){limited=true;continue;}
    const key=tag.toLowerCase().normalize('NFC'),old=byKey.get(key);
    // Deterministic representative, independent of provider list order.
    if(old===undefined||tag<old)byKey.set(key,tag);
  }
  const keys=[...byKey.keys()].sort(),n=keys.length;
  if(!n)return empty(limited);
  let hash=0;for(const c of owner)hash=(Math.imul(hash,31)+c.charCodeAt(0))>>>0;
  const count=Math.min(n,FOR_YOU_TAG_READS);
  const start=(hash%n+(Math.floor(now/FOR_YOU_TAG_SLOT_MS)%n)*FOR_YOU_TAG_READS)%n;
  const tags=Array.from({length:count},(_,i)=>byKey.get(keys[(start+i)%n]!)!);
  return {tags,coverage:{known:n,sampled:tags.length,limited}};
}
/** Honest coverage metadata; no promise that a time slot was actually read. */
export function forYouTagCoverageText(coverage:ForYouTagCoverage|undefined):string|null{
  if(!coverage||(!coverage.limited&&coverage.known<=coverage.sampled))return null;
  if(!Number.isInteger(coverage.known)||coverage.known<0||coverage.known>FOR_YOU_MAX_FOLLOWED_TAGS||
     !Number.isInteger(coverage.sampled)||coverage.sampled<0||coverage.sampled>Math.min(coverage.known,FOR_YOU_TAG_READS))return null;
  return `This sample reads ${coverage.sampled} of ${coverage.known} known followed hashtags. Sources rotate on fresh reads.${coverage.limited?' The provider’s returned list may be incomplete.':''}`;
}
