import {postText,type FilterablePost} from '../content-filter';
import {vectorsForText} from './index-store';
import {DISCOVERY_RANK_MAX,type RankCandidate} from './discovery-ranking';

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
