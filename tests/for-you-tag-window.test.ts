import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {planForYouTagWindow,forYouTagCoverageText,FOR_YOU_TAG_SLOT_MS,FOR_YOU_TAG_READS} from '../src/lib/for-you-tag-window';
const owner='00000000-0000-4000-8000-000000000001',now=1_800_000_000_000;
const pool=(n:number)=>Array.from({length:n},(_,i)=>({name:'tag'+i}));
describe('bounded For You followed hashtag fairness',()=>{
 test('all 200 known tags covered in 50 consecutive refresh slots, exactly four distinct reads per slot',()=>{
   for(const n of [1,3,4,5,19,20,21,127,128,199,200]){
     const rows=pool(n),seen=new Set<string>();
     for(let i=0;i<Math.ceil(n/FOR_YOU_TAG_READS);i++){
       const w=planForYouTagWindow(rows,owner,now+i*FOR_YOU_TAG_SLOT_MS);
       expect(w.tags.length).toBe(Math.min(n,4));expect(new Set(w.tags).size).toBe(w.tags.length);
       w.tags.forEach(t=>seen.add(t));expect(w.coverage.known).toBe(n);
     }
     expect(seen.size).toBe(n);
   }
 });
 test('same slot stable across provider reorder, NFC and case dedup; invalid names never become URLs',()=>{
   const rows=[{name:'Café'},{name:'cafe\u0301'},{name:'#CAT'},{name:'cat'},{name:'日'},{name:'İ'},{name:'https://evil.test'},{name:'x/y'},null,{name:'x'.repeat(101)}];
   const first=planForYouTagWindow(rows,owner,now),second=planForYouTagWindow([...rows].reverse(),owner,now);
   expect(first).toEqual(second);expect(first.coverage.known).toBe(4);expect(first.coverage.limited).toBe(true);
   expect(first.tags.every(t=>/^[\p{L}\p{N}_]{1,100}$/u.test(t))).toBe(true);
 });
 test('malformed or oversized list bounded; explicit incomplete provider coverage and no false exhaustive claim',()=>{
   expect(planForYouTagWindow(pool(201),owner,now)).toEqual({tags:[],coverage:{known:0,sampled:0,limited:true}});
   expect(planForYouTagWindow(null,owner,now).coverage.limited).toBe(true);
   expect(planForYouTagWindow([],owner,now).coverage.limited).toBe(false);
   const w=planForYouTagWindow(pool(20),owner,now,true);expect(w.coverage).toEqual({known:20,sampled:4,limited:true});
   expect(forYouTagCoverageText(w.coverage)).toContain('4 of 20 known followed hashtags');expect(forYouTagCoverageText(w.coverage)).toContain('may be incomplete');
   expect(forYouTagCoverageText({known:3,sampled:3,limited:false})).toBeNull();
 });
 test('existing provider authorization veto and four cursor bound remain, no extra followed-list request',()=>{
   const s=readFileSync('src/lib/fedizen.functions.ts','utf8'),r=s.slice(s.indexOf('export const getForYou ='),s.indexOf('const forYouCursors'));
   expect(r.split('/api/v1/followed_tags?limit=200').length).toBe(2);
   expect(r).toContain('planForYouTagWindow(followed.data,context.userId,Date.now(),!!followed.next)');
   expect(r).toContain('for (const status of [home.status, followed.status])');expect(r).toContain('const tagDenial = tagFeeds.find(t => t.status === 401 || t.status === 403)');
   expect(s).toContain('Object.keys(t).length <= 4');
   for(const p of ['src/components/social/FeedsView.tsx','src/components/f7/MobileFeeds.tsx'])expect(readFileSync(p,'utf8')).toContain('forYouTagCoverageText(d?.tagCoverage)');
 });
});
