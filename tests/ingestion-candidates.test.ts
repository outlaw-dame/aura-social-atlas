import { describe, expect, test } from 'bun:test';
import { ingestionCandidates, ingestionObservations, ingestionRelayIdentities } from '../src/lib/ingestion-candidates';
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

test('one canonical object preserves exact verified overlapping relay subscriptions',()=>{
  const other=tagRelay('science')!;
  const second={...delivery,id:'wrapper2',account:{id:'relay2',acct:other.acct,uri:other.actor}};
  const approved=new Set([relay.actor,other.actor]);
  const out=ingestionObservations([delivery,second,delivery],approved,at);
  expect(out).toHaveLength(1);
  expect(out[0]!.relayActors).toEqual([other.actor,relay.actor].sort());
  expect(ingestionObservations([delivery,second],subscriptions,at)[0]!.relayActors).toEqual([relay.actor]);
  expect(ingestionObservations([delivery,{...second,reblog:{...original,id:'conflicting'}}],approved,at)).toEqual([]);
});

test('relay catalog projects verified public wrapper identity only, preserves conflicts',()=>{
  expect(ingestionRelayIdentities([delivery,delivery,{...delivery,account:{...delivery.account,id:'relay2'}}],subscriptions)).toEqual([{actor:relay.actor,nativeId:'relay1'},{actor:relay.actor,nativeId:'relay2'}]);
  for(const row of [{...delivery,visibility:'private'},{...delivery,reblog:{...original,visibility:'private'}},{...delivery,account:{...delivery.account,uri:'https://evil.example'}},{...delivery,account:{...delivery.account,id:'bad/id'}}])expect(ingestionRelayIdentities([row],subscriptions)).toEqual([]);
  expect(ingestionRelayIdentities([delivery],new Set())).toEqual([]);
});
