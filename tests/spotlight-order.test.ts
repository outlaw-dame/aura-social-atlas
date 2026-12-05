import {describe,expect,test} from 'bun:test';
import {orderClearedSpotlight} from '../src/lib/semantic/spotlight-order';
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
  test('over-budget lists retain their original order instead of truncating',()=>{
    const rows=Array.from({length:41},(_,i)=>row(String(i),'a.example'));
    expect(orderClearedSpotlight(rows,'diverse')).toEqual(rows);
  });
});
