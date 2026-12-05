import {describe,expect,test} from 'bun:test';
import {reciprocalRank,diversifyDiscovery,relatedDiscovery,shingleResemblance} from '../src/lib/semantic/discovery-ranking';
import {localDiscoveryCandidates} from '../src/lib/semantic/discovery-local';
const v=(...xs:number[])=>new Float32Array(xs);
const items=[{id:'a',createdAt:1,vector:v(1,0)},{id:'b',createdAt:2,vector:v(1,0)},{id:'c',createdAt:3,vector:v(0,1)}];
describe('bounded local discovery',()=>{
  test('rank fusion only accepts eligible IDs and ignores duplicated lane entries',()=>{
    const lane={ids:['forbidden','a','a','b'],weight:1};
    const result=reciprocalRank(items,[lane,{ids:['b','c'],weight:1}]);
    expect(result.map(x=>x.candidate.id)).toEqual(['b','a','c']);
    expect(reciprocalRank(items,[lane])).toEqual(reciprocalRank(items,[{...lane,ids:['a','b']}]));
    expect(reciprocalRank([...items,items[0]!],[]).map(x=>x.candidate.id)).toEqual(['c','b']);
    expect(reciprocalRank(items,[]).map(x=>x.candidate.id)).toEqual(['c','b','a']);
  });
  test('diversity reorders rather than destroys distinct originals',()=>{
    const ranked=items.map((candidate,i)=>({candidate,score:1-i*.05}));
    expect(diversifyDiscovery(ranked,3,.75).map(x=>x.candidate.id)).toEqual(['a','c','b']);
    expect(relatedDiscovery(v(2,0),items,.9).map(x=>x.candidate.id)).toEqual(['b','a']);
    expect(relatedDiscovery(v(NaN,1),items,.9)).toEqual([]);
  });
  test('multilingual character resemblance is only evidence, and short strings abstain',()=>{
    const s='这是一个关于开放社交网络和不同语言的公共讨论。我们需要保护不同意见以及内容创作者的权利。';
    expect(shingleResemblance(s,s)).toBe(1);
    expect(shingleResemblance('短文','短文')).toBeNull();
  });
  test('existing local model cache only; no stale cross-owner output',async()=>{
    const post={id:'a',paragraphs:['Original text']};
    const posts=[{post,createdAt:1}];
    let current=true;
    const got=await localDiscoveryCandidates('owner-a','model-a',posts,()=>current,async(uid,model,inputs)=>{
      expect(uid).toBe('owner-a');expect(model).toBe('model-a');expect(inputs[0]?.id).toBe('a');
      return new Map([[0,v(1,0)]]);
    });
    expect(got[0]?.vector).toEqual(v(1,0));
    expect(await localDiscoveryCandidates('owner-a','model-a',posts,()=>current,async()=>{current=false;return new Map([[0,v(1,0)]]);})).toEqual([]);
  });
});
