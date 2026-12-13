import {postText,type FilterablePost} from '../content-filter';
import {vectorsForText} from './index-store';
import {DISCOVERY_RANK_MAX,type RankCandidate} from './discovery-ranking';
import {hybridDiscovery} from './hybrid-discovery';

/** No new index, provider call, model download, or persisted preference.
 * Pass only independently cleared current posts. The supplied fence must
 * cover current owner, grant, policy and model; stale reads return no result.
 * Missing vectors are optional evidence, never moderation clearance. */
export async function localDiscoveryCandidates(
  uid:string,model:string,posts:readonly {post:FilterablePost;createdAt:number}[],
  isCurrent:()=>boolean,read=vectorsForText,
):Promise<RankCandidate[]>{
  if(!uid||!model||posts.length>DISCOVERY_RANK_MAX||!isCurrent())return [];
  const inputs=posts.map((p,n)=>({n,id:p.post.id,text:postText(p.post,1500)}));
  const vectors=await read(uid,model,inputs).catch(()=>new Map<number,Float32Array>());
  if(!isCurrent())return [];
  return posts.map((p,n)=>({id:p.post.id,createdAt:p.createdAt,vector:vectors.get(n)}));
}

/** Only current, independently cleared candidates and an explicitly
 * supplied same-model query vector. This adapter never embeds or queries
 * a provider. The caller owns the exact policy/model/session fence. */
export async function rankLocalHybridDiscovery(uid:string,query:Parameters<typeof hybridDiscovery>[0],posts:readonly {post:FilterablePost;createdAt:number}[],isCurrent:()=>boolean,read=vectorsForText,limit=12){
  if(!uid||posts.length>DISCOVERY_RANK_MAX||!isCurrent()||typeof query.text!=='string'||!query.text.trim()||query.text.length>512)return [];
  const dense=query.dense;
  const capturedQuery={text:query.text,dense:dense&&dense.vector instanceof Float32Array&&dense.vector.length<=2048?{...dense,vector:new Float32Array(dense.vector)}:undefined};
  const inputs=posts.map((p,n)=>({n,id:p.post.id,text:postText(p.post,1500)}));
  const times=posts.map(p=>p.createdAt),model=capturedQuery.dense?.model;
  const vectors=model?await read(uid,model,inputs).catch(()=>new Map<number,Float32Array>()):new Map<number,Float32Array>();
  if(!isCurrent())return [];
  const result=hybridDiscovery(capturedQuery,inputs.map((p,n)=>({id:p.id,text:p.text,createdAt:times[n]!,model,vector:vectors.get(n)})),limit);
  return isCurrent()?result:[];
}
