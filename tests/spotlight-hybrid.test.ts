import {expect,test} from 'bun:test';
import {hybridSpotlightIds,lexicalSpotlightIds,selectSpotlightMatches,spotlightSearchTerm} from '../src/lib/semantic/spotlight-hybrid';
import type {SpotlightItem} from '../src/lib/spotlight';
const row=(id:string,title:string):SpotlightItem=>({id,title,description:'',url:'https://example.org/'+id,provider:'example.org',source:'Bonfire'});
const v=(first:number,second:number)=>{const a=new Float32Array(256);a[0]=first;a[1]=second;return a;};
test('explicit search combines same-device meaning and lexical matches over only current cleared stories',async()=>{
 const rows=[row('a','Social protocol'),row('b','Decentralized community'),row('c','Astronomy')];
 expect(lexicalSpotlightIds(rows,'social')).toEqual(['a']);
 const calls:string[]=[];
 const result=await hybridSpotlightIds(rows,'social',()=>true,async(texts,kind)=>{
   calls.push(kind);return kind==='query'?[v(1,0)]:texts.map(t=>t.includes('Astronomy')?v(0,1):v(1,0));
 });
 expect(result?.ids).toEqual(['a','b']);expect(result?.dense).toBe(true);expect(calls).toEqual(['query','document']);
 expect(selectSpotlightMatches([rows[0]!,rows[2]!],result!.ids)).toEqual([rows[0]]);
 expect(selectSpotlightMatches([rows[0]!,rows[0]!],['a'])).toEqual([]);
});
test('retirement stops document work and output; failed vectors degrade to current lexical only',async()=>{
 const rows=[row('a','Social protocol'),row('b','Other text')];
 let current=true,calls=0;
 expect(await hybridSpotlightIds(rows,'social',()=>current,async()=>{calls++;current=false;return [v(1,0)];})).toBeNull();expect(calls).toBe(1);
 expect(await hybridSpotlightIds(rows,'social',()=>true,async()=>{throw Error('device unavailable');})).toEqual({ids:['a'],dense:false});
 expect(spotlightSearchTerm('x'.repeat(257))).toBeNull();
 expect(lexicalSpotlightIds([row('a','社交网络'),row('b','天文学')],'社交')).toEqual(['a']);
});
test('device work is bounded and retirement stops subsequent batches',async()=>{
 const rows=Array.from({length:50},(_,i)=>row(String(i),'Social '+i));
 let current=true,documentCalls=0;
 expect(await hybridSpotlightIds(rows,'social',()=>current,async(texts,kind)=>{
   if(kind==='query')return [v(1,0)];
   expect(texts.length).toBeLessThanOrEqual(8);documentCalls++;current=false;return texts.map(()=>v(1,0));
 })).toBeNull();expect(documentCalls).toBe(1);
});
