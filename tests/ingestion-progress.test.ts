import {describe,expect,test} from 'bun:test';
import {retainIngestionHints,validateIngestionProgress,initialIngestionProgress,validIngestionCursor,INGESTION_MAX_BYTES,INGESTION_MAX_HINTS} from '../src/lib/ingestion-progress';
const now=Date.parse('2026-12-04T00:15:00Z');
const row=(host:string,n:number,age=0)=>({objectId:'https://'+host+'/objects/'+n,actorId:'https://'+host+'/users/a',handle:'a@'+host,statusId:'native'+n,observedAt:new Date(now-age).toISOString()});
describe('incremental ingestion progress',()=>{
  test('origin balance, count and byte bounds with expiration',()=>{
    const bulk=Array.from({length:240},(_,i)=>row('mastodon.social',i));
    const quiet=row('fosstodon.org',1,1000);
    const old=row('hachyderm.io',1,900_001);
    const got=retainIngestionHints(bulk,[quiet,old],now);
    expect(got.candidates[1]).toEqual(quiet);
    expect(got.candidates).not.toContainEqual(old);
    expect(got.candidates.length).toBeLessThanOrEqual(INGESTION_MAX_HINTS);
    expect(new TextEncoder().encode(JSON.stringify(got.candidates)).length).toBeLessThanOrEqual(INGESTION_MAX_BYTES);
    expect(got.limited).toBe(true);
  });
  test('conflicting identity withheld and timestamps not renewed by retention',()=>{
    const a=row('mastodon.social',1,1000);
    expect(retainIngestionHints([],[a],now).candidates).toEqual([a]);
    expect(retainIngestionHints([{...a,statusId:'wrong'}],[a],now)).toEqual({candidates:[],limited:true});
    expect(retainIngestionHints([a],[a],now).candidates).toEqual([a]);
  });
  test('only complete or bounded pending checkpoints accepted',()=>{
    const first=initialIngestionProgress();
    expect(validateIngestionProgress(first)).toEqual(first);
    const pending={anchor:'old',head:'new',cursor:'opaque',pages:6,gap:false};
    expect(validateIngestionProgress(pending)).toEqual(pending);
    for(const invalid of [{...pending,head:null},{...pending,pages:60},{...pending,cursor:null},{...pending,cursor:'https://evil.org'},{...pending,extra:'data'}])
      expect(validateIngestionProgress(invalid)).toBeNull();
    expect(validIngestionCursor('\ud800')).toBe(false);
  });
});
