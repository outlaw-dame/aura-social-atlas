/** Unicode near-copy evidence, not identity or authorization. All work is
 * local and bounded; collisions only nominate a pair for exact Jaccard. */
const MAX_DOCS=200,MAX_TEXT=1000,EXACT_MAX=24,LANES=64,BAND=4;
export function characterShingles(text:string,max=MAX_TEXT):Set<string>|null{
  if(typeof text!=='string'||!Number.isSafeInteger(max)||max<40||max>6000)return null;
  // Bound raw input before normalization and keep complete code points.
  const chars=Array.from(text.slice(0,max*2).normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim()).slice(0,max);
  if(chars.length<40)return null;
  const out=new Set<string>();for(let i=0;i<=chars.length-5;i++)out.add(chars.slice(i,i+5).join(''));
  return out.size?out:null;
}
export function shingleJaccard(a:ReadonlySet<string>|null,b:ReadonlySet<string>|null):number|null{
  if(!a?.size||!b?.size)return null;
  const [small,large]=a.size<=b.size?[a,b]:[b,a];let intersection=0;
  for(const shingle of small)if(large.has(shingle))intersection++;
  return intersection/(a.size+b.size-intersection);
}
const hash=(text:string)=>{let h=2166136261;for(let i=0;i<text.length;i++)h=Math.imul(h^text.charCodeAt(i),16777619);return h>>>0;};
const mix=(x:number)=>{x=Math.imul(x^(x>>>16),0x7feb352d);x=Math.imul(x^(x>>>15),0x846ca68b);return (x^(x>>>16))>>>0;};
function signature(profile:ReadonlySet<string>):Uint32Array{
  const out=new Uint32Array(LANES);out.fill(0xffffffff);
  for(const shingle of profile){const base=hash(shingle);for(let i=0;i<LANES;i++){const n=mix(base^Math.imul(i+1,0x9e3779b1));if(n<out[i]!)out[i]=n;}}
  return out;
}
type Doc={id:string;text:string};
type Index={similarity:(a:string,b:string)=>number|null;candidatePairs:number;mode:'exact'|'lsh'|'empty'};
/** Exact comparison for small heads; for larger sets, 16 bands of four
 * MinHash lanes. Exact Jaccard verifies each nominated pair; no transitive
 * clustering, content suppression or claim of perfect recall. Profiles are
 * computed once per call, not once per pair. No persistent index. */
export function buildNearCopyIndex(docs:readonly Doc[]):Index{
  const empty:Index={similarity:()=>null,candidatePairs:0,mode:'empty'};
  if(!Array.isArray(docs)||docs.length>MAX_DOCS)return empty;
  const counts=new Map<string,number>();for(const d of docs)if(d&&typeof d.id==='string')counts.set(d.id,(counts.get(d.id)??0)+1);
  const profiles=docs.flatMap(d=>{
    if(!d||typeof d.id!=='string'||!d.id||d.id.length>2048||counts.get(d.id)!==1)return [];
    const value=characterShingles(d.text);return value?[{id:d.id,value}]:[];
  });
  const positions=new Map(profiles.map((p,i)=>[p.id,i])),pairs=new Map<number,number>();
  const key=(a:number,b:number)=>Math.min(a,b)*MAX_DOCS+Math.max(a,b);
  const compare=(a:number,b:number,minimum:number)=>{
    const k=key(a,b);if(pairs.has(k))return;
    const score=shingleJaccard(profiles[a]!.value,profiles[b]!.value);
    pairs.set(k,score!==null&&score>=minimum?score:0);
  };
  const mode=profiles.length<=EXACT_MAX?'exact':'lsh';
  if(mode==='exact'){
    for(let i=0;i<profiles.length;i++)for(let j=i+1;j<profiles.length;j++)compare(i,j,0);
  }else{
    const buckets=new Map<string,number[]>();
    for(let i=0;i<profiles.length;i++){
      const sig=signature(profiles[i]!.value);
      for(let at=0;at<LANES;at+=BAND){
        const band=at+':'+Array.from(sig.subarray(at,at+BAND)).join(',');
        const prior=buckets.get(band)??[];
        for(const j of prior)compare(j,i,.72);
        prior.push(i);buckets.set(band,prior);
      }
    }
  }
  return {mode,candidatePairs:pairs.size,similarity(a,b){
    const x=positions.get(a),y=positions.get(b);
    if(x===undefined||y===undefined||x===y)return null;
    return pairs.get(key(x,y))??0;
  }};
}
