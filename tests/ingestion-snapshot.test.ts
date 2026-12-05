import { describe, expect, test } from 'bun:test';
import { ingestionConfigDigest, validateIngestionSnapshot, validateIngestionObservations, boundIngestionObservations } from '../src/lib/ingestion-snapshot.server';

const row={objectId:'https://mastodon.social/objects/1',actorId:'https://mastodon.social/users/a',handle:'a@mastodon.social',statusId:'native1',observedAt:'2026-12-04T00:00:00Z'};
describe('durable ingestion snapshot adapter',()=>{
  test('only exact identity hints survive untrusted persisted data',()=>{
    expect(validateIngestionSnapshot({candidates:[row],limited:false})).toEqual({candidates:[row],limited:false});
    for(const r of [{...row,content:'private'},{...row,statusId:'../bad'},{...row,observedAt:'not-a-date'},{...row,actorId:'https://fosstodon.org/users/a'},{...row,objectId:'https://mastodon.social/'+ 'x'.repeat(2050)}])
      expect(validateIngestionSnapshot({candidates:[r],limited:false})).toBeNull();
    expect(validateIngestionSnapshot({candidates:[row,row],limited:false})).toBeNull();
    expect(validateIngestionSnapshot({candidates:[row]})).toBeNull();
  });
  test('digest is independent of ordering and isolated by account and subscriptions',async()=>{
    const config={owner:'owner1',handle:'ingestion@fedizen.net',subscriptions:new Set(['a','b'])};
    const first=await ingestionConfigDigest(config);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(await ingestionConfigDigest({...config,subscriptions:new Set(['b','a'])})).toBe(first);
    expect(await ingestionConfigDigest({...config,owner:'owner2'})).not.toBe(first);
    expect(await ingestionConfigDigest({...config,subscriptions:new Set(['a'])})).not.toBe(first);
  });
});

test('bounded index observations contain no unknown fields or arbitrary relay actors',()=>{
  const valid={candidate:row,relayActors:['https://relay.fedi.buzz/tag/technology','https://relay.fedi.buzz/instance/mastodon.social']};
  expect(validateIngestionObservations([valid])).toEqual([valid]);
  for(const bad of [{...valid,relayActors:['https://evil.example/tag/technology']},{...valid,relayActors:['https://relay.fedi.buzz/instance/foo..bar']},{...valid,relayActors:[valid.relayActors[0],valid.relayActors[0]]},{...valid,candidate:{...row,content:'forbidden'}},{...valid,token:'forbidden'}])
    expect(validateIngestionObservations([bad])).toBeNull();
  expect(validateIngestionObservations([valid,valid])).toBeNull();
});

test('multibyte identifiers fit the per-record cap while the entire batch is bounded',()=>{
  const actor='https://relay.fedi.buzz/tag/technology';
  const long={...row,objectId:'https://mastodon.social/'+'日'.repeat(2000),actorId:'https://mastodon.social/'+'語'.repeat(2000)};
  const batch=Array.from({length:120},(_,i)=>({candidate:{...long,objectId:long.objectId+i,statusId:'id'+i},relayActors:[actor]}));
  expect(validateIngestionObservations(batch.slice(0,1))).not.toBeNull();
  const bounded=boundIngestionObservations(batch);
  expect(bounded.limited).toBe(true);
  expect(bounded.observations.length).toBeGreaterThan(1);
  expect(bounded.observations.length).toBeLessThan(120);
  expect(validateIngestionObservations(bounded.observations)).not.toBeNull();
});
