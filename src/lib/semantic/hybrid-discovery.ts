/** Bounded hybrid retrieval over already-cleared current documents.
 * Relevance is never identity, visibility, moderation or a grant. No
 * network, model download, persistent index or behavior history. */
import {DISCOVERY_RANK_MAX,reciprocalRank,relatedDiscovery,type RankCandidate} from './discovery-ranking';
const MAX_TEXT=1500,MAX_QUERY=256,MAX_TERMS=64,LANE=40,K1=1.2,B=.75;
type Doc=RankCandidate&{text:string;model?:string};
type Query={text:string;dense?:{model:string;vector:Float32Array;minimum:number}};
const unsegmented=/[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Lao}\p{Script_Extensions=Khmer}\p{Script_Extensions=Myanmar}]/u;
const words=/[\p{L}\p{N}\p{M}]+/gu;
/** Unicode words plus overlapping character bigrams for scripts commonly
 * written without spaces. Not a language classifier or a learned tokenizer. */
export function discoveryTerms(raw:string,max=MAX_TEXT,includeSingles=false):string[]{
  if(typeof raw!=='string'||!Number.isSafeInteger(max)||max<1||max>MAX_TEXT)return [];
  const text=Array.from(raw.slice(0,max*2).normalize('NFKC').toLowerCase()).slice(0,max).join('');
  const out:string[]=[];
  const emit=(chars:string[],unseg:boolean)=>{
    if(!chars.length)return;
    if(!unseg){if(chars.length<=64)out.push('w:'+chars.join(''));return;}
    if(chars.length===1){out.push('c:'+chars[0]);return;}
    if(includeSingles)for(const c of chars)if(!/^\p{M}$/u.test(c))out.push('c:'+c);
    for(let i=0;i<chars.length-1;i++)out.push('g:'+chars[i]+chars[i+1]);
  };
  for(const match of text.matchAll(words)){
    // A mixed-script span such as Atlas社交 must retain Atlas as a word.
    // Combining marks inherit the preceding script instead of splitting it.
    let chars:string[]=[],kind=false;
    for(const c of Array.from(match[0]!)){
      const next:boolean=chars.length>0&&/^\p{M}$/u.test(c)?kind:unsegmented.test(c);
      if(chars.length&&next!==kind){emit(chars,kind);chars=[];}
      kind=next;chars.push(c);
    }
    emit(chars,kind);
  }
  return out;
}
function eligible(docs:readonly Doc[]):Doc[]{
  if(!Array.isArray(docs)||docs.length>DISCOVERY_RANK_MAX)return [];
  const counts=new Map<string,number>();for(const d of docs)if(d&&typeof d.id==='string')counts.set(d.id,(counts.get(d.id)??0)+1);
  return docs.filter(d=>d&&typeof d.id==='string'&&d.id.length>0&&d.id.length<=2048&&counts.get(d.id)===1&&Number.isFinite(d.createdAt)&&typeof d.text==='string');
}
/** Standard positive BM25 IDF on this exact bounded candidate corpus.
 * Repeated query terms do not amplify a lane; no zero-score fallback. */
export function bm25Discovery(query:string,docs:readonly Doc[]):{id:string;score:number}[]{
  const wanted=[...new Set(discoveryTerms(query,MAX_QUERY))].slice(0,MAX_TERMS);
  if(!wanted.length)return [];
  const candidates=eligible(docs);
  if(!candidates.length)return [];
  const singles=wanted.some(t=>t.startsWith('c:'));
  const corpus=candidates.map(d=>{
    const terms=discoveryTerms(d.text),counts=new Map<string,number>();
    for(const t of terms)counts.set(t,(counts.get(t)??0)+1);
    // Add singleton evidence only when queried; document length remains
    // the original token count so unrelated scripts are not penalized.
    if(singles){const extra=new Map<string,number>();for(const t of discoveryTerms(d.text,MAX_TEXT,true))if(t.startsWith('c:'))extra.set(t,(extra.get(t)??0)+1);for(const [t,n] of extra)counts.set(t,n);}
    return {d,length:terms.length,counts};
  });
  const avg=corpus.reduce((sum,d)=>sum+d.length,0)/corpus.length||1;
  const idf=new Map(wanted.map(t=>{const df=corpus.reduce((n,d)=>n+(d.counts.has(t)?1:0),0);return [t,Math.log(1+(corpus.length-df+.5)/(df+.5))];}));
  return corpus.map(({d,length,counts})=>{
    let score=0;const norm=K1*(1-B+B*length/avg);
    for(const term of wanted){const f=counts.get(term)??0;if(f)score+=idf.get(term)!*f*(K1+1)/(f+norm);}
    return {id:d.id,score,createdAt:d.createdAt};
  }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score||b.createdAt-a.createdAt||(a.id<b.id?-1:a.id>b.id?1:0)).slice(0,LANE).map(({id,score})=>({id,score}));
}
/** Explicit query; only matching lexical or same-model dense candidates
 * enter RRF. Missing/malformed vectors never create a positive match. */
export function hybridDiscovery(query:Query,docs:readonly Doc[],limit=12){
  if(!Number.isSafeInteger(limit)||limit<1||limit>LANE||typeof query?.text!=='string'||!query.text.trim()||query.text.length>MAX_QUERY*2)return [];
  const candidates=eligible(docs),lexical=bm25Discovery(query.text,candidates).map(x=>x.id);
  const q=query.dense;
  const dense=q&&typeof q.model==='string'&&q.model.length>0&&q.model.length<=256?
    relatedDiscovery(q.vector,candidates.filter(d=>d.model===q.model),q.minimum,LANE).map(x=>x.candidate.id):[];
  const matched=new Set([...lexical,...dense]);
  if(!matched.size)return [];
  const lexicalSet=new Set(lexical),denseSet=new Set(dense);
  return reciprocalRank(candidates.filter(d=>matched.has(d.id)),[{ids:lexical,weight:1},{ids:dense,weight:1}],limit)
    .map(x=>({id:x.candidate.id,score:x.score,lexical:lexicalSet.has(x.candidate.id),dense:denseSet.has(x.candidate.id)}));
}
