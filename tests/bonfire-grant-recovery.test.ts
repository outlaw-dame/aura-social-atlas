import { expect, test } from 'bun:test';
import { recoveryMatch } from '../src/lib/bonfire-grant-recovery.server';
import { verifyFedizenReadGrant } from '../src/lib/fedizen.server';

const item = {
  id: '12345678-1234-4234-8234-123456789abc', created_at: '2026-12-30T15:50:33Z',
  scope: 'profile read write follow email openid',
  application: { id: 'diagnostic', redirect_uris: ['https://atlas-staging.damonoutlaw.xyz/fedizen-sign-in-check'] },
};
const match = (data: unknown) => recoveryMatch(data, 'diagnostic');
test('recovery requires one exact isolated incident grant', () => {
  expect(match([item])).toEqual(item);
  expect(match([])).toBe('absent');
  expect(match([{...item,application:{...item.application,id:'regular'}}])).toBe('absent');
  expect(match([{...item,application:null}])).toBe('incomplete');
  expect(match([{...item,id:'../tokens'}])).toBe('unsupported');
  expect(match(Array(40).fill(item))).toBe('incomplete');
  expect(match([item,{...item,id:'12345678-1234-4234-8234-123456789abd'}])).toBe('ambiguous');
  for(const patch of [
    {created_at:'2026-12-30T15:50:08Z'}, {created_at:'2026-12-30T15:50:39Z'},
    {scope:'read write follow'}, {application:{...item.application,redirect_uris:['https://atlas-staging.damonoutlaw.xyz/fedizen/callback']}},
  ]) expect(match([{...item,...patch}])).toBe('ambiguous');
});
test('a matching handle cannot substitute for the verified provider subject', async () => {
  const fetcher = (async () => Response.json({id:'account-a',acct:'same'})) as typeof fetch;
  expect(await verifyFedizenReadGrant('dummy-one',fetcher,'account-b')).toBeNull();
  expect(await verifyFedizenReadGrant('dummy-two',fetcher,'account-a')).toBe('same');
});
