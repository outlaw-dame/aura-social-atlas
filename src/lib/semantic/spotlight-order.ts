import type {SpotlightItem} from '../spotlight';
import {DISCOVERY_RANK_MAX,reciprocalRank} from './discovery-ranking';
import {buildNearCopyIndex} from './near-copy';
export type SpotlightOrder='default'|'recent'|'diverse';
const publishedAt=(item:SpotlightItem)=>{const t=Date.parse(item.published??'');return Number.isFinite(t)?t:null;};
const stamp=(item:SpotlightItem)=>publishedAt(item)??0;
const recentFirst=(a:SpotlightItem,b:SpotlightItem)=>{
  const x=publishedAt(a),y=publishedAt(b);
  return (x===null?(y===null?0:1):y===null?-1:y-x)||(a.id<b.id?-1:a.id>b.id?1:0);
};
/** Retains the entire eligible list. No inference, new candidates or
 * moderation decisions. Unknown dates remain last in recent mode. */
export function orderClearedSpotlight(items:readonly SpotlightItem[],mode:SpotlightOrder):SpotlightItem[]{
  if(mode==='default')return [...items];
  const count=new Map<string,number>();
  for(const item of items)count.set(item.id,(count.get(item.id)??0)+1);
  const unique=items.filter(item=>count.get(item.id)===1);
  if(mode==='recent')return [...unique].sort(recentFirst);
  // Rank a bounded candidate window, then diversify at most 40. Keep every
  // other independently cleared story in its original relative order.
  const window=unique.slice(0,DISCOVERY_RANK_MAX);
  const recent=[...window].sort(recentFirst);
  const candidates=window.map(item=>({id:item.id,createdAt:stamp(item)}));
  const ranked=reciprocalRank(candidates,[{ids:window.map(x=>x.id),weight:2},{ids:recent.filter(x=>publishedAt(x)!==null).map(x=>x.id),weight:1}],40);
  const lookup=new Map(window.map(item=>[item.id,item]));
  const resemblance=buildNearCopyIndex(ranked.map(x=>{const item=lookup.get(x.candidate.id)!;return {id:item.id,text:[item.title,item.description].join(' ')};}));
  const host=(item:SpotlightItem)=>{
    try{return new URL(item.url).hostname.toLowerCase();}catch{return '';}
  };
  const pool=ranked.map(x=>({item:lookup.get(x.candidate.id)!,score:x.score}));
  const max=pool[0]?.score||1;
  const selected:SpotlightItem[]=[],penalties=new Map<string,number>();
  // Bounded MMR-style lexical/publisher diversity. Precompute profiles;
  // large heads use MinHash candidate selection with exact verification.
  // No destructive dedup, vector inference or engagement model.
  while(pool.length){
    let best=0,score=-Infinity;
    for(let i=0;i<pool.length;i++){
      const p=pool[i]!,v=.75*p.score/max-.25*(penalties.get(p.item.id)??0);
      if(v>score){best=i;score=v;}
    }
    const chosen=pool.splice(best,1)[0]!.item;
    selected.push(chosen);
    for(const p of pool){
      const samePublisher=host(chosen)&&host(chosen)===host(p.item)?.toLowerCase()?0.6:0;
      const similarity=resemblance.similarity(chosen.id,p.item.id)??0;
      penalties.set(p.item.id,Math.max(penalties.get(p.item.id)??0,samePublisher,similarity));
    }
  }
  const selectedIds=new Set(selected.map(item=>item.id));
  return [...selected,...unique.filter(item=>!selectedIds.has(item.id))];
}

/** Shared desktop/mobile layout. Only Default may group by image availability.
 * Explicit ordering uses the same overall display budget without moving items. */
export function spotlightPresentation(items:readonly SpotlightItem[],mode:SpotlightOrder):{featured:SpotlightItem[];rest:SpotlightItem[]}{
  if(mode!=='default')return {featured:[],rest:items.slice(0,13)};
  const featured=items.filter(it=>it.image).slice(0,5);
  const ids=new Set(featured.map(it=>it.id));
  return {featured,rest:items.filter(it=>!ids.has(it.id)).slice(0,8)};
}
