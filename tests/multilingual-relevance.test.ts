import {expect,test} from 'bun:test';
import {bm25Discovery,discoveryTerms} from '../src/lib/semantic/hybrid-discovery';
import {validateJudgedQueries,evaluateRelevance,calibrateRelevance,relevanceMetrics,type JudgedQuery} from '../src/lib/semantic/relevance-evaluation';
const samples=[
 ['en','community garden','A community garden opens in the neighborhood','Astronomy report'],
 ['fr','cafe\u0301','Un café et des livres','Un match de football'],
 ['es','biblioteca pública','La biblioteca pública abre sus puertas','Cocina italiana'],
 ['de','Stadtbibliothek','Die Stadtbibliothek öffnet morgen','Neue Fußballregeln'],
 ['ar','الطاقة الشمسية','تطوير الطاقة الشمسية في المدينة','تاريخ كرة القدم'],
 ['hi','सौर ऊर्जा','शहर में सौर ऊर्जा का विकास','फुटबॉल प्रतियोगिता'],
 ['ru','солнечная энергия','солнечная энергия для города','история футбола'],
 ['ko','공공 도서관','공공 도서관 개관 소식','축구 경기 결과'],
 ['zh','社交网络','Atlas社交网络支持开放协议','足球比赛结果'],
 ['ja','図書館','新しい図書館が開館しました','サッカー大会結果'],
 ['th','เครือข่าย','ระบบเครือข่ายสังคมออนไลน์','ผลการแข่งขันฟุตบอล'],
 ['id','energi surya','pengembangan energi surya untuk kota','pertandingan sepak bola'],
] as const;
test('mixed script words remain searchable and single unsegmented characters have evidence',()=>{
 expect(discoveryTerms('Atlas社交')).toEqual(['w:atlas','g:社交']);
 const docs=[{id:'a',text:'Atlas社交网络',createdAt:1},{id:'b',text:'Astronomy',createdAt:2}];
 expect(bm25Discovery('Atlas',docs).map(x=>x.id)).toEqual(['a']);
 expect(bm25Discovery('社',docs).map(x=>x.id)).toEqual(['a']);
});
test('synthetic multilingual fixture reports separate language metrics and does not fabricate dense results',()=>{
 const raw=samples.map(([language,query,positive,negative],i)=>({id:String(i),language,split:'holdout',query,documents:[{id:'a-negative',text:negative,grade:0},{id:'z-positive',text:positive,grade:2}]}));
 const report=evaluateRelevance(validateJudgedQueries(raw),'holdout');
 expect(report.languages).toBe(12);expect(report.macro.lexical?.ndcg).toBe(1);expect(report.macro.lexical?.recall).toBe(1);
 expect(report.macro.baseline?.ndcg).toBeLessThan(1);expect(report.macro.hybrid).toBeUndefined();
 console.info('Synthetic multilingual lexical regression',JSON.stringify({languages:report.languages,macro:report.macro}));
});
const vec=(a:number,b:number)=>Array.from({length:256},(_,i)=>i===0?a:i===1?b:0);
const q=(id:string,split:JudgedQuery['split'],wrong:number)=>({id,language:'en',split,query:'topic '+id,model:'embeddinggemma-300m:256',queryVector:vec(1,0),documents:[{id:'a',text:'Other',grade:0,vector:vec(wrong,1-wrong)},{id:'z',text:'Topic',grade:2,vector:vec(1,0)}]});
test('holdout cannot change calibration and incomplete vector rows cannot masquerade as dense evidence',()=>{
 const c=q('cal','calibration',.4),h=q('held','holdout',.9);
 const a=calibrateRelevance(validateJudgedQueries([c,h])),b=calibrateRelevance(validateJudgedQueries([c,q('held','holdout',.1)]));
 expect(a.chosen).toBe(b.chosen);expect(a.holdout.queries).toBe(1);
 expect(()=>validateJudgedQueries([c,{...h,query:c.query}])).toThrow();
 expect(()=>validateJudgedQueries([{...c,documents:[{...c.documents[0],vector:undefined},c.documents[1]]}])).toThrow();
 expect(relevanceMetrics(['unknown','z','z'],c.documents)).toEqual({ndcg:1,mrr:1,recall:1});
});

test('Japanese prolonged sound marks remain in the Katakana run without false standalone word hits',()=>{
 expect(discoveryTerms('スーパー')).toEqual(['g:スー','g:ーパ','g:パー']);
 const docs=[{id:'relevant',text:'近所のスーパーが開店',createdAt:1},{id:'unrelated',text:'ユーザーの設定',createdAt:2}];
 expect(bm25Discovery('スーパー',docs).map(x=>x.id)).toEqual(['relevant']);
});
