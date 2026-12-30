import { describe, test } from 'node:test';
import { deepStrictEqual, match, strictEqual } from 'node:assert';
import { BONFIRE_PROVIDER, BONFIRE_SCOPES, friendlyBonfireError, isEmbeddedPreview, readOAuthError, shouldRouteBonfireSignInError, safeNextPath, standaloneAuthUrl } from './bonfire-auth';

describe('bonfire auth', () => {
  test('uses the prefixed custom provider id', () => {
    strictEqual(BONFIRE_PROVIDER, 'custom:app-oidc');
  });
  test('requests identity scopes only', () => {
    deepStrictEqual(BONFIRE_SCOPES.split(' ').sort(), ['email', 'openid', 'profile']);
  });
  test('reads errors from query and hash', () => {
    deepStrictEqual(readOAuthError('https://a.app/?error=access_denied&error_description=No'), { code: 'access_denied', description: 'No' });
    strictEqual(readOAuthError('https://a.app/#error=server_error&error_description=Boom')?.code, 'server_error');
    strictEqual(readOAuthError('https://a.app/?x=1'), null);
  });
  test('declined delegated/API check consent stays at its own callback, not the login screen', () => {
    strictEqual(shouldRouteBonfireSignInError('https://atlas.example/fedizen/callback?error=access_denied'), false);
    strictEqual(shouldRouteBonfireSignInError('https://atlas.example/fedizen-sign-in-check?error=invalid_scope'), false);
    strictEqual(shouldRouteBonfireSignInError('https://atlas.example/auth?error=access_denied'), false);
    strictEqual(shouldRouteBonfireSignInError('https://atlas.example/?error=access_denied'), true);
    strictEqual(shouldRouteBonfireSignInError('https://atlas.example/fedizen/callback-other?error=access_denied'), true);
  });
  test('explains a missing provider', () => {
    match(friendlyBonfireError('Unsupported provider: custom provider custom:app-oidc not found'), /switched on/);
  });
  test('rejects off-site next paths', () => {
    strictEqual(safeNextPath('//evil.com'), '/');
    strictEqual(safeNextPath('https://evil.com'), '/');
    strictEqual(safeNextPath('/saved'), '/saved');
  });
  test('treats a window-less environment as not embedded', () => {
    strictEqual(isEmbeddedPreview(), false);
  });
  test('standalone link is the absolute same-origin /auth page', () => {
    strictEqual(standaloneAuthUrl('https://x.lovable.app'), 'https://x.lovable.app/auth');
    strictEqual(standaloneAuthUrl('https://x.lovable.app/'), 'https://x.lovable.app/auth');
  });
});

describe('friendlyBonfireError token exchange', () => {
  test('maps a rejected Fedizen client to an owner-actionable message', () => {
    const msg = friendlyBonfireError('server_error Unable to exchange external code: 3CrZ');
    match(msg, /client ID/);
    strictEqual(msg.includes('3CrZ'), false);
  });
});
