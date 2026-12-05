import { dot, normalize } from './vectors';

export const DISCOVERY_RANK_MAX=200;
const MAX_RESULTS=40, MAX_LANES=8, MAX_DIM=2048, RRF_K=60;
export type RankCandidate={id:string;createdAt:number;vector?:Float32Array};
export type RankLane={ids:readonly string[];weight:number};
const valid=(v:Float32Array|undefined)=>v instanceof Float32Array&&v.length>0&&v.length<=MAX_DIM&&v.every(Number.isFinite)&&v.some(n=>n!==0);
const tie=(a:RankCandidate,b:RankCandidate)=>b.createdAt-a.createdAt||(a.id<b.id?-1:a.id>b.id?1:0);
const clean=(candidates:readonly RankCandidate[])=>{
  if(candidates.length>DISCOVERY_RANK_MAX)return [];
  const counts=new Map<string,number>();
  for(const c of candidates)counts.set(c.id,(counts.get(c.id)??0)+1);
  return candidates.filter(c=>typeof c.id==='string'&&c.id.length>0&&c.id.length<=2048&&Number.isFinite(c.createdAt)&&counts.get(c.id)===1);
};
/** Caller supplies ONLY current, independently authorized and moderated items.
 * No ranking score, similarity or source membership can authorize a post.
 * No learned engagement model or inferred personal preference. */
export function reciprocalRank(candidates:readonly RankCandidate[],lanes:readonly RankLane[],limit=MAX_RESULTS){
  if(!Number.isInteger(limit)||limit<1||limit>MAX_RESULTS||lanes.length>MAX_LANES)return [];
  const eligible=clean(candidates);
  const scores=new Map(eligible.map(c=>[c.id,0]));
  for(const lane of lanes){
    if(lane.ids.length>DISCOVERY_RANK_MAX||!Number.isFinite(lane.weight)||lane.weight<=0||lane.weight>10)continue;
    const seen=new Set<string>();let rank=0;
    for(const id of lane.ids){
      if(seen.has(id)||!scores.has(id))continue;
      seen.add(id);rank++;
      scores.set(id,scores.get(id)!+lane.weight/(RRF_K+rank));
    }
  }
  return eligible.map(c=>({candidate:c,score:scores.get(c.id)!})).sort((a,b)=>b.score-a.score||tie(a.candidate,b.candidate)).slice(0,limit);
}
/** Greedy MMR-style diversification over a bounded already ranked list.
 * Scores normalized within this candidate set; vectors must come from one
 * exact model/input. Missing vectors preserve base order (no fake match).
 * This reorders, never deletes a distinct original as a semantic duplicate. */
export function diversifyDiscovery(ranked:readonly {candidate:RankCandidate;score:number}[],limit=MAX_RESULTS,lambda=.75){
  if(ranked.length>DISCOVERY_RANK_MAX||!Number.isInteger(limit)||limit<1||limit>MAX_RESULTS||!Number.isFinite(lambda)||lambda<0||lambda>1)return [];
  const ids=new Set(clean(ranked.map(x=>x.candidate)).map(c=>c.id));
  const pool=ranked.filter(x=>ids.has(x.candidate.id)&&Number.isFinite(x.score)&&x.score>=0).sort((a,b)=>b.score-a.score||tie(a.candidate,b.candidate));
  const max=pool[0]?.score||1;
  const vectors=new Map(pool.filter(x=>valid(x.candidate.vector)).map(x=>[x.candidate.id,normalize(x.candidate.vector!)]));
  const redundancy=new Map<string,number>(),out:typeof pool=[];
  while(pool.length&&out.length<limit){
    let best=0,bestScore=-Infinity;
    for(let i=0;i<pool.length;i++){
      const p=pool[i]!,score=lambda*p.score/max-(1-lambda)*(redundancy.get(p.candidate.id)??0);
      if(score>bestScore){bestScore=score;best=i;}
    }
    const chosen=pool.splice(best,1)[0]!;out.push(chosen);
    const a=vectors.get(chosen.candidate.id);if(!a)continue;
    for(const p of pool){
      const b=vectors.get(p.candidate.id);
      if(b&&a.length===b.length)redundancy.set(p.candidate.id,Math.max(redundancy.get(p.candidate.id)??0,Math.min(1,Math.max(0,dot(a,b)))));
    }
  }
  return out;
}
/** Exact bounded cosine baseline, no ANN infrastructure or network needed.
 * The caller sets a model-specific calibrated minimum, not a global truth. */
export function relatedDiscovery(query:Float32Array,candidates:readonly RankCandidate[],minimum:number,limit=12){
  if(!valid(query)||!Number.isFinite(minimum)||minimum<0||minimum>1||!Number.isInteger(limit)||limit<1||limit>MAX_RESULTS)return [];
  const q=normalize(query);
  return clean(candidates).flatMap(c=>valid(c.vector)&&c.vector!.length===q.length?[{candidate:c,score:Math.max(-1,Math.min(1,dot(q,normalize(c.vector!))))}]:[])
    .filter(x=>x.score>=minimum).sort((a,b)=>b.score-a.score||tie(a.candidate,b.candidate)).slice(0,limit);
}
/** Character shingles are useful across scripts without an English tokenizer.
 * Candidate-pair resemblance only; never a basis for destructive dedup.
 * Short text abstains, distinct opinions can have similar wording. */
export function shingleResemblance(a:string,b:string):number|null{
  const shingles=(text:string)=>{
    const chars=Array.from(text.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim().slice(0,6000));
    if(chars.length<40)return null;
    const s=new Set<string>();
    for(let i=0;i<=chars.length-5;i++)s.add(chars.slice(i,i+5).join(''));
    return s;
  };
  const x=shingles(a),y=shingles(b);if(!x||!y)return null;
  let common=0;for(const s of x)if(y.has(s))common++;
  return common/(x.size+y.size-common);
}
