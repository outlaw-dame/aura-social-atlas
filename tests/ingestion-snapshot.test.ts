import { describe, expect, test } from 'bun:test';
import { ingestionConfigDigest, validateIngestionSnapshot } from '../src/lib/ingestion-snapshot.server';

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
