import {describe,expect,test} from 'bun:test';
import {orderClearedSpotlight,spotlightPresentation} from '../src/lib/semantic/spotlight-order';
import {readFileSync} from 'node:fs';
import type {SpotlightItem} from '../src/lib/spotlight';
const row=(id:string,host:string,day?:string):SpotlightItem=>({id,source:'Bonfire',title:'Public discussion '+id,description:'A verified and current public contribution from '+host,url:'https://'+host+'/'+id,provider:host,published:day});
describe('local story ordering',()=>{
  test('default preserves order and recent is deterministic with unknown dates last',()=>{
    const rows=[row('a','a.example'),row('b','a.example','2026-12-01'),row('c','b.example','2026-12-04')];
    expect(orderClearedSpotlight(rows,'default')).toEqual(rows);
    expect(orderClearedSpotlight(rows,'recent').map(x=>x.id)).toEqual(['c','b','a']);
  });
  test('diversity can change repeated publisher order without removing a distinct story',()=>{
    const rows=[row('a','a.example'),row('b','a.example'),row('c','b.example')];
    const sorted=orderClearedSpotlight(rows,'diverse');
    expect(sorted.map(x=>x.id)).toEqual(['a','c','b']);
    expect(new Set(sorted)).toEqual(new Set(rows));
  });
  test('larger lists still sort by date and diversify a bounded head without dropping the tail',()=>{
    const rows=Array.from({length:205},(_,i)=>row(String(i),i%2?'a.example':'b.example',new Date(Date.UTC(2026,0,1+i)).toISOString()));
    const recent=orderClearedSpotlight(rows,'recent');
    expect(recent[0]?.id).toBe('204');expect(recent.at(-1)?.id).toBe('0');
    const diverse=orderClearedSpotlight(rows,'diverse');
    expect(diverse).toHaveLength(rows.length);expect(new Set(diverse)).toEqual(new Set(rows));
    const chosen=new Set(diverse.slice(0,40));
    expect(diverse.slice(40)).toEqual(rows.filter(x=>!chosen.has(x)));
  });
  test('unknown publication dates are last even when a known date predates Unix epoch',()=>{
    expect(orderClearedSpotlight([row('unknown','a.example'),row('old','b.example','1960-01-01')],'recent').map(x=>x.id)).toEqual(['old','unknown']);
  });
  test('mobile explicit ordering retains the verified creator card without nesting it in an external link',()=>{
    const source=readFileSync('src/components/f7/Discover.tsx','utf8');
    const ranked=source.slice(source.indexOf("{presentationOrder !== 'default' && rest.length"),source.indexOf("{presentationOrder === 'default' && rest.length"));
    expect(ranked).toContain('rest.map(it => <article key={it.id}');
    expect(ranked).toContain('<ArticleCard article={asArticle(it)} />');
    expect(ranked).not.toContain('<ListItem');
    expect(source).toContain('authors: it.authorAccounts?.length ? it.authorAccounts : it.authorAccount ? [it.authorAccount] : []');
  });
  test('mixed image stories preserve explicit ranking in the shared presentation',()=>{
    const rows=[row('new','a.example','2026-12-04'),{...row('old','b.example','2026-12-01'),image:'https://b.example/image.png'},row('mid','c.example','2026-12-03')];
    expect(spotlightPresentation(rows,'default')).toEqual({featured:[rows[1]],rest:[rows[0],rows[2]]});
    for(const mode of ['recent','diverse'] as const){
      const ranked=orderClearedSpotlight(rows,mode);
      expect(spotlightPresentation(ranked,mode)).toEqual({featured:[],rest:ranked});
    }
    const large=Array.from({length:20},(_,i)=>row(String(i),'a.example'));
    expect(spotlightPresentation(large,'recent').rest).toEqual(large.slice(0,13));
    for(const path of ['src/components/social/Spotlight.tsx','src/components/f7/Discover.tsx']){
      const source=readFileSync(path,'utf8');
      expect(source).toContain('spotlightPresentation(matches');
      expect(source).not.toContain('items.filter(it => it.image)');
    }
  });
});

test('near-copy diversity retains every distinct original and does not touch default or chronological order',()=>{
  const base='A long public report on community-owned gardens and the practical work of improving neighborhood access to fresh food.';
  const rows=[{...row('a','a.example'),description:base},{...row('b','b.example'),description:base},{...row('c','c.example'),description:'A distinct report on telescope observations and stellar spectroscopy in the southern hemisphere.'}];
  expect(orderClearedSpotlight(rows,'default')).toEqual(rows);
  const diverse=orderClearedSpotlight(rows,'diverse');expect(diverse.map(x=>x.id)).toEqual(['a','c','b']);expect(new Set(diverse)).toEqual(new Set(rows));
});
