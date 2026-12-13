import {expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {forYouIndexedLaneEligible} from '../src/lib/for-you-indexed-lane';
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
   const view=read(path);expect(view).toContain('<ForYouFollowedStories');expect(view).toContain('q.isFetchedAfterMount&&q.isSuccess&&!!d&&!d.error&&!(d as {kept?:true}).kept');
 }
 const lane=read('social/ForYouFollowedStories.tsx');
 expect(lane).toContain('open&&<Stories');expect(lane).toContain('useCuratedSpotlight(FOLLOWED,{surface,visible:true})');expect(lane).not.toContain('useServerFn');
 const hook=read('social/useCuratedSpotlight.ts');
 expect(hook).toContain('const active=diagnostics?.visible!==false');expect(hook).toContain('const ingestionEnabled = active&&');expect(hook).toContain('if(!selected||!identity||epoch===null||!ingestionEnabled)return;');
 expect(hook).toContain('useStrictSpotlightFilters(ingestionSubjects,ingestionEnabled)');expect(hook).toContain('useStrictSpotlightFilters(filterable,active)');
});
