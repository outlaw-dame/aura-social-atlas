import { describe, expect, test } from 'bun:test';
import { decideProviderHomeWindow, storedWindowSchema } from '../src/lib/fedizen-window-revision';
import { providerWindowRevisionEnabled, validateFedizenOwnerHomeWindow } from '../src/lib/fedizen-window-revision.server';

const expected = {
  atlasOwnerId: '123e4567-e89b-42d3-a456-426614174000',
  providerHandle: 'writer@fedizen.net',
  grantGeneration: 'f74cc6d6-37d1-4468-8b27-6bde6ce93962',
  feed: 'HOME' as const,
  after: 'cursor_opaque_0001',
  scope: 'WINDOW_ONLY' as const,
  validatedWindow: 'window_opaque_00000001',
  revision: 'revision_opaque_00000001',
};
const reply = (patch: Record<string, unknown> = {}) => ({
  viewerHomeWindow: {
    status: 'CURRENT', complete: true, feed: 'HOME', scope: 'WINDOW_ONLY',
    viewerHandle: 'writer@fedizen.net',
    validatedWindow: expected.validatedWindow,
    revision: expected.revision,
    unchanged: true, ...patch,
  },
});

describe('proposed complete Fedizen window authorization (OFF by default)', () => {
  test('only exact owner, window, scope and revision with complete unchanged verdict permit reuse', () => {
    expect(storedWindowSchema.safeParse(expected).success).toBe(true);
    expect(decideProviderHomeWindow(reply(), expected)).toEqual({
      kind: 'reuse', revision: expected.revision, validatedWindow: expected.validatedWindow,
    });
    expect(decideProviderHomeWindow(reply({ viewerHandle: 'WRITER@FEDIZEN.NET' }), expected).kind).toBe('reuse');
  });

  test.each([
    ['other owner', { viewerHandle: 'intruder@fedizen.net' }, 'denied'],
    ['missing window', { validatedWindow: null }, 'unavailable'],
    ['wrong window', { validatedWindow: 'another_window_000001' }, 'unavailable'],
    ['wrong feed', { feed: 'LOCAL' }, 'unavailable'],
    ['wrong coverage', { scope: 'FEED_WIDE' }, 'unavailable'],
    ['incomplete current', { complete: false }, 'unavailable'],
    ['incomplete provider', { status: 'INCOMPLETE' }, 'unavailable'],
    ['permission withdrawn', { status: 'DENIED' }, 'denied'],
    ['stale provider', { status: 'STALE_REVISION' }, 'refresh'],
    ['modified content', { unchanged: false }, 'refresh'],
    ['revision change after delete', { revision: 'revision_opaque_00000002' }, 'refresh'],
    ['unknown verdict', { status: 'MAYBE_CURRENT' }, 'unavailable'],
    ['missing source revision', { revision: null }, 'unavailable'],
    ['server returns post bodies despite metadata-only contract', { posts: [{ id: 'secret' }] }, 'unavailable'],
    ['unknown added provider field', { sentAt: 123 }, 'unavailable'],
  ] as const)('%s never authorizes previous post body', (_name, patch, kind) => {
    expect(decideProviderHomeWindow(reply(patch), expected)).toEqual({ kind });
  });

  test('GraphQL partial errors, missing data and malformed scope cannot prove freshness', () => {
    for(const body of [null, undefined, [], {}, {errors:[{message:'unavailable'}],...reply()},
      {viewerHomeWindow:null}, {viewerHomeWindow:{}},
      {viewerHomeWindow:{...reply().viewerHomeWindow, complete: 'true'}},
    ]) expect(decideProviderHomeWindow(body, expected).kind).toBe('unavailable');
  });

  test('a client-claimed audience/handle/grant must not bypass bound stored-window validation', () => {
    expect(decideProviderHomeWindow(reply(), {...expected, providerHandle: 'other@fedizen.net'}).kind).toBe('denied');
    expect(decideProviderHomeWindow(reply(), {...expected, grantGeneration: 'non-uuid'}).kind).toBe('unavailable');
    expect(decideProviderHomeWindow(reply(), {...expected, validatedWindow: 'x'}).kind).toBe('unavailable');
    expect(decideProviderHomeWindow(reply(), {...expected, revision: 'x'}).kind).toBe('unavailable');
    expect(decideProviderHomeWindow(reply(), {...expected, after: '../bad'}).kind).toBe('unavailable');
  });

  test('no production provider call occurs with rollout OFF', async () => {
    // The server utility checks the flags before attempting tokenFor/GraphQL;
    // this test uses no owner credentials and cannot contact Fedizen.
    expect(providerWindowRevisionEnabled()).toBe(false);
    expect(await validateFedizenOwnerHomeWindow(expected.atlasOwnerId, expected))
      .toEqual({ kind: 'unavailable' });
  });
});
