import { describe, expect, test } from 'bun:test';
import { ingestionCandidates } from '../src/lib/ingestion-candidates';
import { tagRelay } from '../src/lib/fedibuzz';
const relay = tagRelay('technology')!;
const at = '2026-12-04T00:00:00Z';
const subscriptions = new Set([relay.actor]);
const original = { id:'native1', uri:'https://mastodon.social/objects/1', visibility:'public', account:{id:'author1',acct:'ann@mastodon.social',uri:'https://mastodon.social/users/ann'}, content:'private account context must not copy', favourited:true, bookmarked:true };
const delivery = { id:'wrapper1', visibility:'public', account:{id:'relay1',acct:relay.acct,uri:relay.actor}, reblog:original };
describe('ingestion candidate boundary', () => {
  test('deduplicates the original and projects only lookup hints', () => {
    expect(ingestionCandidates([delivery,{...delivery,id:'wrapper2'}],subscriptions,at)).toEqual([{objectId:original.uri,actorId:original.account.uri,handle:original.account.acct,statusId:original.id,observedAt:at}]);
  });
  test('rejects nonpublic, unknown or forged relays, quotes and nested boosts', () => {
    for (const row of [
      {...delivery,visibility:'private'}, {...delivery,reblog:{...original,visibility:'unlisted'}},
      {...delivery,account:{...delivery.account,uri:'https://mastodon.social/users/fake'}},
      {...delivery,reblog:{...original,quote:{}}}, {...delivery,reblog:{...original,reblog:original}},
      {...delivery,reblog:{...original,account:{...original.account,uri:'https://fosstodon.org/users/ann'}}},
      original,
    ]) expect(ingestionCandidates([row],subscriptions,at)).toEqual([]);
    expect(ingestionCandidates([delivery],new Set(),at)).toEqual([]);
    expect(ingestionCandidates(Array(121).fill(delivery),subscriptions,at)).toEqual([]);
  });
  test('conflicting native identities for one canonical object are withheld', () => {
    expect(ingestionCandidates([delivery,{...delivery,reblog:{...original,id:'different'}}],subscriptions,at)).toEqual([]);
  });
  test('supports exact subscribed instance relay', () => {
    const actor='https://relay.fedi.buzz/instance/mastodon.social';
    expect(ingestionCandidates([{...delivery,account:{id:'relay2',acct:'instance-mastodon.social@relay.fedi.buzz',uri:actor}}],new Set([actor]),at)).toHaveLength(1);
  });
});
