import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {ingestionSpotlightEntries,rotateIngestionHints} from '../src/lib/ingestion-spotlight';

const row={
  id:'native1',uri:'https://mastodon.social/objects/1',url:'https://mastodon.social/@ann/1',
  visibility:'public',content:'<p>Original story discussion.</p>',created_at:'2026-12-04T00:00:00Z',
  account:{id:'author1',acct:'ann@mastodon.social',username:'ann',display_name:'Ann',uri:'https://mastodon.social/users/ann'},
  tags:[{name:'Technology'}],media_attachments:[{type:'image',url:'https://mastodon.social/media/1.png',description:'filter this description'}],
  card:{url:'https://example.org/story',title:'An interesting technology story',description:'A sufficiently detailed preview description for the story.'},
};
describe('optional ingestion Spotlight source',()=>{
  test('each eligible card retains its original source filter fields',()=>{
    const entries=ingestionSpotlightEntries([row]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.subject).toMatchObject({statusId:'native1',authorId:'author1',visibility:'public',tags:['Technology'],alt:['filter this description']});
    expect(entries[0]!.item.sourceAccounts).toEqual([{id:'author1',handle:'ann@mastodon.social',actorUrl:'https://mastodon.social/users/ann'}]);
    expect(ingestionSpotlightEntries([{...row,visibility:'private'}])).toEqual([]);
    expect(ingestionSpotlightEntries([{...row,sensitive:true}])).toEqual([]);
  });
  test('rotation changes bounded selection and preserves all candidates',()=>{
    const hints=[1,2,3,4,5,6,7];
    const a=rotateIngestionHints(hints,'owner-a',0);
    const b=rotateIngestionHints(hints,'owner-a',120_000);
    expect(a).not.toEqual(b);
    expect([...a].sort()).toEqual(hints);
    expect(rotateIngestionHints([], 'owner-a',0)).toEqual([]);
  });
  test('independent owner source stays gated and cannot supply raw shared credentials',()=>{
    const source=readFileSync('src/lib/spotlight.functions.ts','utf8').split('export const getViewerIngestionSpotlight')[1]!;
    expect(source).toContain("ATLAS_INGESTION_SPOTLIGHT!=='verified'");
    expect(source).toContain('if(!ownerWitnessEnabled() || !sharedFedizenBudgetEnabled())return empty;');
    expect(source).toContain('ownerPersonalRead<IngestionSpotlightResult>(context.userId, connected');
    expect(source).toContain('fedizenGet(connected.access_token,path,{background:true,freshProvider:true})');
    expect(source).toContain("evidence.policy.domainCoverage!=='complete'");
    expect(source).toContain('if(!evidence.isCurrent())');
    expect(source).not.toContain('tokenFor(config.owner)');
    const ui=readFileSync('src/components/social/useCuratedSpotlight.ts','utf8');
    expect(ui).toContain("['spotlight-viewer', identity, 'ingestion']");
    expect(ui).toContain('ingestionScreen.cleared.has(e.subject.id)');
    expect(ui).toContain('useStrictSpotlightFilters(filterable,active)');
    const loading=ui.slice(ui.indexOf('loading: spotlightInitialLoading'),ui.indexOf('unavailable,',ui.indexOf('loading: spotlightInitialLoading'))+100);
    expect(loading).not.toContain('ingestion.');
  });
});
