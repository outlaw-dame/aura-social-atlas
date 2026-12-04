import { describe, expect, test } from 'bun:test';
import { tagRelay, verifiedRelayAccountId } from '../src/lib/fedibuzz';

const relay = tagRelay('technology')!;
const account = { id: 'remote-relay-id', acct: relay.acct, uri: relay.actor, url: relay.actor };
describe('FediBuzz account identity before mutation', () => {
  test('exact actor and handle, including canonical URL-only provider shape', () => {
    expect(verifiedRelayAccountId(account, relay)).toBe(account.id);
    expect(verifiedRelayAccountId({...account, uri: null}, relay)).toBe(account.id);
  });
  test('rejects substituted IDs, aliases, explicit conflicting URIs and malformed rows', () => {
    for (const a of [
      {...account, id:'../other'}, {...account, acct:'technology@fedizen.net'},
      {...account, acct:'tag-other@relay.fedi.buzz'},
      {...account, uri:'https://relay.fedi.buzz/tag/other'},
      {...account, uri:null, url:'https://example.org/other'},
      {...account, uri: ''}, {...account, uri:null, url:null},
      null, [account],
    ]) expect(verifiedRelayAccountId(a, relay)).toBeNull();
  });
});
