import {expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {forYouIndexedLaneEligible,nativeForYouLaneReady,forYouStoryState} from '../src/lib/for-you-indexed-lane';
import {selectedDiscoveryQueryKey} from '../src/components/social/selected-discovery-reconciliation';
test('For You indexed lane waits for native readiness, visible view, gate and current session',()=>{
 const base={enabled:true,visible:true,nativeReady:true,owner:'owner',epoch:3};
 expect(forYouIndexedLaneEligible(base)).toBe(true);
 for(const change of [{enabled:false},{visible:false},{nativeReady:false},{owner:undefined},{epoch:null}])expect(forYouIndexedLaneEligible({...base,...change})).toBe(false);
 expect(selectedDiscoveryQueryKey('owner',{kind:'followed'},3)).toEqual(['spotlight-viewer','owner','ingestion','selected','followed',3]);
});
test('both views use explicit optional story lane and hidden Spotlight cannot start a competing selected controller',()=>{
 const read=(p:string)=>readFileSync('src/components/'+p,'utf8');
 for(const path of ['social/FeedsView.tsx','f7/MobileFeeds.tsx']){
   const view=read(path);expect(view).toContain('<ForYouFollowedStories');expect(view).toContain('nativeForYouLaneReady(q)');
 }
 const lane=read('social/ForYouFollowedStories.tsx');
 expect(lane).toContain('open&&<Stories');expect(lane).toContain('useCuratedSpotlight(FOLLOWED,{surface,visible:true})');expect(lane).not.toContain('useServerFn');
 const hook=read('social/useCuratedSpotlight.ts');
 expect(hook).toContain('const active=diagnostics?.visible!==false');expect(hook).toContain('const ingestionEnabled = active&&');expect(hook).toContain('if(!selected||!identity||epoch===null||!ingestionEnabled)return;');
 expect(hook).toContain('useStrictSpotlightFilters(ingestionSubjects,ingestionEnabled)');expect(hook).toContain('useStrictSpotlightFilters(filterable,active)');
});

test('checked cache remount admits independent lane without forcing a native refetch',()=>{
 const fresh={isSuccess:true,isFetching:false,isFetchedAfterMount:false,dataUpdatedAt:100,data:{}};
 expect(nativeForYouLaneReady(fresh)).toBe(true);
 expect(nativeForYouLaneReady({...fresh,isFetching:true})).toBe(false);
 expect(nativeForYouLaneReady({...fresh,isFetchedAfterMount:true,isFetching:true})).toBe(true);
 for(const data of [undefined,{error:'unavailable'},{kept:true as const}])expect(nativeForYouLaneReady({...fresh,data})).toBe(false);
 expect(nativeForYouLaneReady({...fresh,dataUpdatedAt:0})).toBe(false);
});

test('partial optional source failure retains cleared stories, not mandatory failures',()=>{
 const base={loading:false,checking:false,unavailable:false,screeningUnavailable:false,sourcesUnavailable:true,count:2};
 expect(forYouStoryState(base)).toBe('stories');
 expect(forYouStoryState({...base,count:0})).toBe('unavailable');
 expect(forYouStoryState({...base,unavailable:true})).toBe('unavailable');
 expect(forYouStoryState({...base,screeningUnavailable:true})).toBe('unavailable');
 expect(forYouStoryState({...base,checking:true})).toBe('checking');
 expect(forYouStoryState({...base,count:0,sourcesUnavailable:false})).toBe('empty');
 expect(readFileSync('src/components/social/ForYouFollowedStories.tsx','utf8')).toContain("const state=forYouStoryState({loading,checking,unavailable,screeningUnavailable,sourcesUnavailable,count:items.length})");
});
