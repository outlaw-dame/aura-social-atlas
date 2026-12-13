import {expect,test} from 'bun:test';
import {bm25Discovery,hybridDiscovery,discoveryTerms} from '../src/lib/semantic/hybrid-discovery';
import {rankLocalHybridDiscovery} from '../src/lib/semantic/discovery-local';
const v=(...xs:number[])=>new Float32Array(xs);
const docs=[
 {id:'lexical',text:'Open social protocol federation and interoperable public services',createdAt:1,model:'m1',vector:v(0,1)},
 {id:'both',text:'A social protocol for a community',createdAt:2,model:'m1',vector:v(1,0)},
 {id:'dense',text:'A decentralized public network',createdAt:3,model:'m1',vector:v(.99,.01)},
 {id:'wrong',text:'Unrelated topic',createdAt:4,model:'m2',vector:v(1,0)},
 {id:'invalid',text:'Unrelated subject',createdAt:5,model:'m1',vector:v(NaN,1)},
];
test('hybrid ranks lexical and same-model dense matches, no unmatched or duplicate candidates',()=>{
 const query={text:'social protocol',dense:{model:'m1',vector:v(1,0),minimum:.8}};
 const result=hybridDiscovery(query,docs);
 expect(result[0]?.id).toBe('both');
 expect(result.find(x=>x.id==='both')).toMatchObject({lexical:true,dense:true});
 expect(result.find(x=>x.id==='lexical')).toMatchObject({lexical:true,dense:false});
 expect(result.find(x=>x.id==='dense')).toMatchObject({lexical:false,dense:true});
 expect(result.some(x=>x.id==='wrong'||x.id==='invalid')).toBe(false);
 expect(hybridDiscovery(query,[...docs,docs[1]!]).some(x=>x.id==='both')).toBe(false);
 expect(hybridDiscovery({text:'unmatched'},docs)).toEqual([]);
 expect(hybridDiscovery({text:'social protocol'},docs).map(x=>x.id)).toEqual(bm25Discovery('social protocol',docs).map(x=>x.id));
});
test('Unicode lexical evidence supports unsegmented scripts and normalized terms without claiming translation',()=>{
 const rows=[{id:'zh',text:'公共社交网络保护创作者权利',createdAt:1},{id:'th',text:'ระบบเครือข่ายสังคมออนไลน์',createdAt:2},{id:'fr',text:'CAFÉ et culture',createdAt:3},{id:'en',text:'public social networks',createdAt:4}];
 expect(bm25Discovery('社交网络',rows).map(x=>x.id)).toEqual(['zh']);
 expect(bm25Discovery('เครือข่าย',rows).map(x=>x.id)).toEqual(['th']);
 expect(bm25Discovery('cafe\u0301',rows).map(x=>x.id)).toEqual(['fr']);
 expect(discoveryTerms('ＡＢＣ')).toEqual(['w:abc']);
 expect(bm25Discovery('café café',rows)).toEqual(bm25Discovery('café',rows));
 expect(hybridDiscovery({text:'social'},Array.from({length:201},(_,i)=>({id:String(i),text:'social',createdAt:i})))).toEqual([]);
});
test('local adapter reads exact cached inputs only, aborts retired scope, lexical-only makes no vector read',async()=>{
 const posts=[{post:{id:'a',paragraphs:['Social protocol']},createdAt:1},{post:{id:'b',paragraphs:['Other text']},createdAt:2}];
 let current=true,calls=0;
 const read:NonNullable<Parameters<typeof rankLocalHybridDiscovery>[4]>=async(uid,model,inputs)=>{
   calls++;expect(uid).toBe('owner');expect(model).toBe('m1');expect(inputs.map(x=>x.id)).toEqual(['a','b']);return new Map([[0,v(1,0)],[1,v(1,0)]]);
 };
 const q={text:'social',dense:{model:'m1',vector:v(1,0),minimum:.9}};
 expect((await rankLocalHybridDiscovery('owner',q,posts,()=>current,read)).map(x=>x.id)).toEqual(['a','b']);expect(calls).toBe(1);
 expect((await rankLocalHybridDiscovery('owner',{text:'social'},posts,()=>current,read)).map(x=>x.id)).toEqual(['a']);expect(calls).toBe(1);
 expect(await rankLocalHybridDiscovery('owner',q,posts,()=>current,async()=>{current=false;return new Map([[0,v(1,0)]]);})).toEqual([]);
});
