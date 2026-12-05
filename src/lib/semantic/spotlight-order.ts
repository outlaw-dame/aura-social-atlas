import type {SpotlightItem} from '../spotlight';
import {reciprocalRank,shingleResemblance} from './discovery-ranking';
export type SpotlightOrder='default'|'recent'|'diverse';
const stamp=(item:SpotlightItem)=>{const t=Date.parse(item.published??'');return Number.isFinite(t)?t:0;};
/** Retains the entire eligible list. No inference, new candidates or
 * moderation decisions. Unknown dates remain last in recent mode. */
export function orderClearedSpotlight(items:readonly SpotlightItem[],mode:SpotlightOrder):SpotlightItem[]{
  if(mode==='default'||items.length>40)return [...items];
  const count=new Map<string,number>();
  for(const item of items)count.set(item.id,(count.get(item.id)??0)+1);
  const unique=items.filter(item=>count.get(item.id)===1);
  const recent=[...unique].sort((a,b)=>stamp(b)-stamp(a)||(a.id<b.id?-1:a.id>b.id?1:0));
  if(mode==='recent')return recent;
  const candidates=unique.map(item=>({id:item.id,createdAt:stamp(item)}));
  const ranked=reciprocalRank(candidates,[{ids:unique.map(x=>x.id),weight:2},{ids:recent.filter(x=>stamp(x)>0).map(x=>x.id),weight:1}],40);
  const lookup=new Map(unique.map(item=>[item.id,item]));
  const text=new Map(unique.map(item=>[item.id,[item.title,item.description].join(' ').slice(0,1000)]));
  const host=(item:SpotlightItem)=>{
    try{return new URL(item.url).hostname.toLowerCase();}catch{return '';}
  };
  const pool=ranked.map(x=>({item:lookup.get(x.candidate.id)!,score:x.score}));
  const max=pool[0]?.score||1;
  const selected:SpotlightItem[]=[],penalties=new Map<string,number>();
  // Bounded MMR-style lexical/publisher diversity. Exact copies are not
  // deleted. This is not semantic vector reranking or an engagement model.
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
      const similarity=shingleResemblance(text.get(chosen.id)!,text.get(p.item.id)!)??0;
      penalties.set(p.item.id,Math.max(penalties.get(p.item.id)??0,samePublisher,similarity));
    }
  }
  return selected;
}
