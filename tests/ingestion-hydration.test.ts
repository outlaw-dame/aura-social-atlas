import { describe, expect, test } from 'bun:test';
import { hydrateIngestionCandidates } from '../src/lib/ingestion-hydration.server';
import type { SpotlightModeration } from '../src/lib/spotlight-curation';
const policy:SpotlightModeration={blockedHandles:[],mutedHandles:[],blockedIds:[],mutedIds:[],blockedDomains:[],domainCoverage:'complete'};
const hint=(n:number)=>({objectId:'https://mastodon.social/objects/'+n,actorId:'https://mastodon.social/users/a',handle:'a@mastodon.social',statusId:'native'+n,observedAt:'2026-12-04T00:00:00Z'});
const status=(n:number)=>({uri:hint(n).objectId,id:hint(n).statusId,visibility:'public',account:{id:'author',acct:hint(n).handle,uri:hint(n).actorId}});
const evidence={policy,isCurrent:()=>true};
describe('ingestion hydration is viewer-authorized, bounded and incremental',()=>{
  test('reuse a native viewer observation, no additional request',async()=>{
    const got=await hydrateIngestionCandidates([hint(1)],[status(1)],evidence,async()=>{throw Error('unexpected request')});
    expect(got).toEqual({rows:[status(1)],limited:false,unavailable:false});
  });
  test('only three missing candidates can make exact native ID requests',async()=>{
    const paths:string[]=[];
    const got=await hydrateIngestionCandidates([1,2,3,4,5].map(hint),[],evidence,async p=>{
      paths.push(p);return {status:200,data:[status(Number(p.slice(-1)))]};
    });
    expect(paths).toEqual([1,2,3].map(n=>'/api/v1/statuses/native'+n));
    expect(got.rows).toHaveLength(3);
    expect(got.limited).toBe(true);
  });
  test('deny missing coverage, blocked domains and mismatched or private native results',async()=>{
    let calls=0;
    const read=async()=>{calls++;return {status:200,data:[status(1)]}};
    expect((await hydrateIngestionCandidates([hint(1)],[],{...evidence,policy:{...policy,domainCoverage:'unavailable'}},read)).rows).toEqual([]);
    expect((await hydrateIngestionCandidates([hint(1)],[],{...evidence,policy:{...policy,blockedDomains:['mastodon.social']}},read)).rows).toEqual([]);
    expect((await hydrateIngestionCandidates([hint(1)],[{...status(1),visibility:'private'}],evidence,read)).rows).toEqual([]);
    expect((await hydrateIngestionCandidates([hint(1)],[{...status(1),id:'wrong'}],evidence,read)).rows).toEqual([]);
    expect(calls).toBe(0);
  });
  test('optional refusal keeps independent authorized rows; invalidation withdraws all',async()=>{
    const got=await hydrateIngestionCandidates([hint(1),hint(2),hint(3)],[status(1)],evidence,async()=>({status:429,data:[]}));
    expect(got).toEqual({rows:[status(1)],limited:true,unavailable:true});
    let current=true;
    const stale=await hydrateIngestionCandidates([hint(1),hint(2)],[status(1)],{policy,isCurrent:()=>current},async()=>{
      current=false;return {status:200,data:[status(2)]};
    });
    expect(stale.rows).toEqual([]);
    expect(stale.unavailable).toBe(true);
  });
});
