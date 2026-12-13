import type {SpotlightItem} from '../spotlight';
import {hybridDiscovery} from './hybrid-discovery';
import type {EmbedKind} from './vectors';
const MAX_ITEMS=40,MAX_QUERY=256,MAX_TEXT=1000,MINIMUM=.55;
const model='embeddinggemma-300m:256';
type Embed=(texts:string[],kind:EmbedKind)=>Promise<Float32Array[]>;
const valid=(v:unknown):v is Float32Array=>v instanceof Float32Array&&v.length===256&&v.every(Number.isFinite)&&v.some(x=>x!==0);
export function spotlightSearchTerm(raw:string):string|null{
  if(typeof raw!=='string'||raw.length>MAX_QUERY*2)return null;
  const text=raw.normalize('NFKC').trim();
  return text&&Array.from(text).length<=MAX_QUERY?text:null;
}
function documents(items:readonly SpotlightItem[]){
  const counts=new Map<string,number>();for(const item of items)counts.set(item.id,(counts.get(item.id)??0)+1);
  return items.filter(x=>counts.get(x.id)===1).slice(0,MAX_ITEMS).map(x=>({id:x.id,text:Array.from([x.title,x.description].join(' ').slice(0,MAX_TEXT*2)).slice(0,MAX_TEXT).join(''),createdAt:Number.isFinite(Date.parse(x.published??''))?Date.parse(x.published!):0}));
}
export function lexicalSpotlightIds(items:readonly SpotlightItem[],raw:string):string[]{
  const text=spotlightSearchTerm(raw);return text?hybridDiscovery({text},documents(items)).map(x=>x.id):[];
}
/** Explicit local-only search on a current, already-screened input set.
 * No provider embedding, model start, durable storage, or new candidates.
 * A retired scope is not a lexical fallback: the caller computes lexical
 * matches afresh from its current cleared items. */
export async function hybridSpotlightIds(items:readonly SpotlightItem[],raw:string,current:()=>boolean,embed:Embed):Promise<{ids:string[];dense:boolean}|null>{
  const text=spotlightSearchTerm(raw);
  if(!text||!current())return null;
  const docs=documents(items);
  const fallback=()=>current()?{ids:hybridDiscovery({text},docs).map(x=>x.id),dense:false}:null;
  if(!docs.length)return fallback();
  try{
    const q=await embed([text],'query');
    if(!current())return null;
    if(q.length!==1||!valid(q[0]))return fallback();
    // A bounded explicit request only, in small sequential batches. Stop
    // work after any owner/input/model retirement; never queue the whole pool.
    const vectors:Float32Array[]=[];
    for(let start=0;start<docs.length;start+=8){
      if(!current())return null;
      const batch=docs.slice(start,start+8);
      const found=await embed(batch.map(x=>x.text),'document');
      if(!current())return null;
      if(found.length!==batch.length||!found.every(valid))return fallback();
      vectors.push(...found);
    }
    const ids=hybridDiscovery({text,dense:{model,vector:q[0],minimum:MINIMUM}},docs.map((d,i)=>({...d,model,vector:vectors[i]}))).map(x=>x.id);
    return current()?{ids,dense:true}:null;
  }catch{return fallback();}
}
/** A rank result is only an ordering of the current eligible list. */
export function selectSpotlightMatches(items:readonly SpotlightItem[],ids:readonly string[]):SpotlightItem[]{
  const counts=new Map<string,number>(),lookup=new Map<string,SpotlightItem>();
  for(const item of items){counts.set(item.id,(counts.get(item.id)??0)+1);lookup.set(item.id,item);}
  return [...new Set(ids)].slice(0,12).flatMap(id=>counts.get(id)===1?[lookup.get(id)!]:[]);
}
