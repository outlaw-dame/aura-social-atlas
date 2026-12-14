/** Offline judged-candidate evaluation; never a production ranker or
 * authorization source. Only aggregates leave the evaluation function. */
import {bm25Discovery,hybridDiscovery} from './hybrid-discovery';
import {relatedDiscovery} from './discovery-ranking';
export type JudgedDocument={id:string;text:string;grade:number;vector?:number[];createdAt?:number};
export type JudgedQuery={id:string;language:string;split:'calibration'|'holdout';query:string;documents:JudgedDocument[];queryVector?:number[];model?:string};
type Metric={ndcg:number;mrr:number;recall:number};
type Lane='baseline'|'lexical'|'dense'|'hybrid';
const MAX_QUERIES=1000,MAX_DOCS=40,DIM=256,K=10;
const code=/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;
const vector=(v:unknown):v is number[]=>Array.isArray(v)&&v.length===DIM&&v.every(n=>typeof n==='number'&&Number.isFinite(n)&&Math.abs(n)<=1e6)&&v.some(n=>n!==0);
export function validateJudgedQueries(raw:unknown):JudgedQuery[]{
  if(!Array.isArray(raw)||!raw.length||raw.length>MAX_QUERIES)throw Error('invalid query count');
  const keys=new Set<string>(),texts=new Set<string>();
  return raw.map(x=>{
    if(!x||typeof x!=='object'||typeof x.id!=='string'||!x.id||x.id.length>128||typeof x.language!=='string'||!code.test(x.language)||!['calibration','holdout'].includes(x.split)||typeof x.query!=='string'||!x.query.trim()||x.query.length>512||!Array.isArray(x.documents)||x.documents.length<2||x.documents.length>MAX_DOCS)throw Error('invalid judged query');
    const key=x.language+'|'+x.id,normalized=x.language+'|'+x.query.normalize('NFKC').trim().toLowerCase();
    if(keys.has(key)||texts.has(normalized))throw Error('duplicate query across evaluation split');keys.add(key);texts.add(normalized);
    const ids=new Set<string>();
    const docs=x.documents.map((d:JudgedDocument)=>{
      if(!d||typeof d.id!=='string'||!d.id||d.id.length>2048||ids.has(d.id)||typeof d.text!=='string'||d.text.length>6000||!Number.isInteger(d.grade)||d.grade<0||d.grade>3||d.createdAt!==undefined&&!Number.isFinite(d.createdAt)||d.vector!==undefined&&!vector(d.vector))throw Error('invalid judged document');
      ids.add(d.id);return {...d};
    });
    if(!docs.some((d:JudgedDocument)=>d.grade>0)||!docs.some((d:JudgedDocument)=>d.grade===0))throw Error('require positive and negative judgments');
    const dense=x.queryVector!==undefined||docs.some((d:JudgedDocument)=>d.vector!==undefined);
    if(dense&&(!vector(x.queryVector)||x.model!=='embeddinggemma-300m:256'||!docs.every((d:JudgedDocument)=>vector(d.vector))))throw Error('incomplete or incompatible dense judgments');
    return {id:x.id,language:x.language,split:x.split,query:x.query,documents:docs,...(dense?{queryVector:x.queryVector,model:x.model}:{})};
  });
}
export function relevanceMetrics(ids:readonly string[],documents:readonly JudgedDocument[]):Metric{
  const labels=new Map(documents.map(d=>[d.id,d.grade])),ranked=[...new Set(ids)].filter(id=>labels.has(id)).slice(0,K);
  const gain=(g:number,i:number)=>(2**g-1)/Math.log2(i+2);
  const ideal=[...labels.values()].sort((a,b)=>b-a).slice(0,K).reduce((sum,g,i)=>sum+gain(g,i),0);
  const actual=ranked.reduce((sum,id,i)=>sum+gain(labels.get(id)!,i),0);
  const first=ranked.findIndex(id=>labels.get(id)!>0),positives=[...labels.values()].filter(g=>g>0).length;
  return {ndcg:ideal?actual/ideal:0,mrr:first<0?0:1/(first+1),recall:positives?ranked.filter(id=>labels.get(id)!>0).length/positives:0};
}
function scores(q:JudgedQuery,threshold:number):Partial<Record<Lane,Metric>>{
  const docs=q.documents.map(d=>({id:d.id,text:d.text,createdAt:d.createdAt??0,model:q.model,vector:d.vector?new Float32Array(d.vector):undefined}));
  // Deterministic baseline without judging order leakage from the fixture.
  const baseline=[...docs].sort((a,b)=>b.createdAt-a.createdAt||(a.id<b.id?-1:a.id>b.id?1:0)).map(d=>d.id);
  const result:Partial<Record<Lane,Metric>>={baseline:relevanceMetrics(baseline,q.documents),lexical:relevanceMetrics(bm25Discovery(q.query,docs).map(d=>d.id),q.documents)};
  if(q.queryVector&&q.model){
    const vector=new Float32Array(q.queryVector);
    result.dense=relevanceMetrics(relatedDiscovery(vector,docs,threshold,K).map(d=>d.candidate.id),q.documents);
    result.hybrid=relevanceMetrics(hybridDiscovery({text:q.query,dense:{model:q.model,vector,minimum:threshold}},docs,K).map(d=>d.id),q.documents);
  }
  return result;
}
type Aggregate=Metric&{queries:number};
const mean=(rows:Metric[]):Aggregate=>({queries:rows.length,ndcg:rows.reduce((s,r)=>s+r.ndcg,0)/rows.length,mrr:rows.reduce((s,r)=>s+r.mrr,0)/rows.length,recall:rows.reduce((s,r)=>s+r.recall,0)/rows.length});
type Grouped=Map<string,Partial<Record<Lane,Metric[]>>>;
function accumulate(grouped:Grouped,language:string,metrics:Partial<Record<Lane,Metric>>){
  const group=grouped.get(language)??{};
  for(const [lane,metric] of Object.entries(metrics) as [Lane,Metric][]) (group[lane]??=[]).push(metric);
  grouped.set(language,group);
}
function summarize(grouped:Grouped){
  const byLanguage:Record<string,Partial<Record<Lane,Aggregate>>>=Object.create(null);
  for(const [language,lanes] of [...grouped].sort(([a],[b])=>a.localeCompare(b))){
    byLanguage[language]=Object.fromEntries(Object.entries(lanes).map(([lane,rows])=>[lane,mean(rows)]));
  }
  const macro:Partial<Record<Lane,Aggregate>>={};
  for(const lane of ['baseline','lexical','dense','hybrid'] as const){
    const rows=Object.values(byLanguage).flatMap(x=>x[lane]?[x[lane]!]:[]);
    if(rows.length)macro[lane]={...mean(rows),queries:rows.reduce((s,x)=>s+x.queries,0)};
  }
  return {languages:grouped.size,byLanguage,macro};
}
export function evaluateRelevance(queries:readonly JudgedQuery[],split:JudgedQuery['split'],threshold=.55){
  if(!Number.isFinite(threshold)||threshold<0||threshold>1)throw Error('invalid threshold');
  const subset=queries.filter(q=>q.split===split);
  const grouped:Grouped=new Map(),paired:Grouped=new Map();
  const coverage=new Map<string,{queries:number;withVectors:number}>();
  let withVectors=0;
  for(const q of subset){
    // Score each query once. Baseline and lexical may use every query,
    // but a model comparison must use exactly the same judged pools.
    const metrics=scores(q,threshold);
    accumulate(grouped,q.language,metrics);
    const count=coverage.get(q.language)??{queries:0,withVectors:0};
    count.queries++;
    if(metrics.dense!==undefined&&metrics.hybrid!==undefined){
      count.withVectors++;withVectors++;
      accumulate(paired,q.language,metrics);
    }
    coverage.set(q.language,count);
  }
  const pairedSummary=summarize(paired);
  return {split,threshold,queries:subset.length,...summarize(grouped),
    vectorCoverage:{queries:subset.length,withVectors,byLanguage:Object.fromEntries([...coverage].sort(([a],[b])=>a.localeCompare(b)))},
    pairedDense:{queries:withVectors,...pairedSummary}};
}
/** Choose on calibration only. Holdout cannot influence the threshold.
 * A tie chooses the stricter floor. Never alter runtime config. */
export function calibrateRelevance(queries:readonly JudgedQuery[]){
  const grid=[.35,.45,.55,.65,.75];
  const trials=grid.map(threshold=>evaluateRelevance(queries,'calibration',threshold));
  const ranked=trials.filter(x=>x.pairedDense.macro.hybrid).sort((a,b)=>b.pairedDense.macro.hybrid!.ndcg-a.pairedDense.macro.hybrid!.ndcg||b.threshold-a.threshold);
  const chosen=ranked[0]?.threshold??null;
  return {chosen,calibration:trials.map(x=>({threshold:x.threshold,macro:x.macro,vectorCoverage:x.vectorCoverage,pairedDense:x.pairedDense})),holdout:evaluateRelevance(queries,'holdout',chosen??.55)};
}
