import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { withdrawThenRevoke, mayRevokeAfterWithdrawal } from '../src/lib/fedizen-disconnect-order';

describe('Fedizen local-first disconnect / P0 #325', () => {
  test('a slow or failing remote issuer cannot keep the Atlas row authorized', async () => {
    const rows = new Map([['alice', 'old-token'], ['bob', 'bob-token']]);
    let enterRemote!: () => void, finishRemote!: () => void;
    const remoteStarted = new Promise<void>(resolve => { enterRemote = resolve; });
    const remoteWait = new Promise<void>(resolve => { finishRemote = resolve; });
    const calls: string[] = [];
    const result = withdrawThenRevoke(
      async () => {
        calls.push('local-CAS');
        return rows.delete('alice');
      },
      async () => {
        calls.push('remote-started');
        enterRemote();
        await remoteWait; // controlled failed /oauth/revoke, no timer/sleep
        calls.push('remote-failed');
        return false;
      },
    );
    await remoteStarted;
    expect(rows.has('alice')).toBe(false);
    expect(rows.get('bob')).toBe('bob-token');
    expect(calls).toEqual(['local-CAS', 'remote-started']);
    finishRemote();
    expect(await result).toBe(false);
    expect(rows.has('alice')).toBe(false);
    expect(calls).toEqual(['local-CAS', 'remote-started', 'remote-failed']);
  });

  test('a concurrently replaced token is never revoked or deleted', async () => {
    const rows = new Map([['alice', 'new-token']]);
    let attemptedRemote = 0;
    await expect(withdrawThenRevoke(
      async () => {
        if (rows.get('alice') !== 'old-token') return false;
        return rows.delete('alice');
      },
      async () => { attemptedRemote++; return true; },
    )).rejects.toThrow('Fedizen connection changed during disconnect.');
    expect(rows.get('alice')).toBe('new-token');
    expect(attemptedRemote).toBe(0);
  });

  test('same-bearer new consent generation rejects stale disconnect without remote revoke', async () => {
    const canonical = new Map([['alice', { token: 'same-bearer', generation: 'fresh' }]]);
    let remoteCalls = 0;
    await expect(withdrawThenRevoke(
      async () => {
        const current = canonical.get('alice');
        if (current?.token !== 'same-bearer' || current.generation !== 'old') return false;
        return canonical.delete('alice');
      },
      async () => { remoteCalls++; return true; },
    )).rejects.toThrow('Fedizen connection changed during disconnect.');
    expect(canonical.get('alice')).toEqual({ token: 'same-bearer', generation: 'fresh' });
    expect(remoteCalls).toBe(0);
  });

  test('missing/failed PostgreSQL CAS never calls the remote issuer', async () => {
    for (const action of [
      async () => false,
      async (): Promise<boolean> => { throw new Error('DB_UNREACHABLE'); },
    ]) {
      let calls = 0;
      await expect(withdrawThenRevoke(action, async () => { calls++; return true; })).rejects.toThrow();
      expect(calls).toBe(0);
    }
  });

  test('a confirmed local withdrawal is not rolled back if remote revoke throws', async () => {
    let removed = false;
    await expect(withdrawThenRevoke(
      async () => { removed = true; return true; },
      async (): Promise<boolean> => { throw new Error('issuer timeout'); },
    )).rejects.toThrow('issuer timeout');
    expect(removed).toBe(true);
  });

  test('reconnect observed after CAS suppresses delayed provider revoke', async () => {
    let rows = false; // false: owner row deleted; true: replacement committed
    expect(await mayRevokeAfterWithdrawal(async () => rows)).toBe(true);
    rows = true;
    expect(await mayRevokeAfterWithdrawal(async () => rows)).toBe(false);
    expect(await mayRevokeAfterWithdrawal(async () => { throw new Error('DB offline'); })).toBe(false);
    // An uncertain read (not a literal false) must also refuse the remote revoke.
    expect(await mayRevokeAfterWithdrawal(async () => undefined as unknown as boolean)).toBe(false);
  });

  test('the real owner handler commits the correct SHA-256 CAS before calling revoke', () => {
    const server = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    const body = server.slice(server.indexOf('export async function disconnect('),
      server.indexOf('/** Server-side schema projection', server.indexOf('export async function disconnect(')));
    const issuer = body.indexOf(".select('access_token, client_id, cache_generation')");
    const coordinator = body.indexOf('withdrawThenRevoke(async () =>');
    const localDelete = body.indexOf("await db.rpc('atlas_disconnect_fedizen_grant_generation'");
    const localFence = body.indexOf('await forgetConnection(userId);', localDelete);
    const registry = body.indexOf('await issuingApps(db, clientId)');
    const remote = body.indexOf('return mayRevoke ? revokeFedizenToken(conn.access_token, apps) : false;');
    expect(issuer).toBeGreaterThan(0);
    expect(issuer).toBeLessThan(coordinator);
    expect(coordinator).toBeLessThan(localDelete);
    expect(localDelete).toBeLessThan(localFence);
    expect(localFence).toBeLessThan(remote);
    expect(localFence).toBeLessThan(registry);
    const replacement = body.indexOf("const mayRevoke = await mayRevokeAfterWithdrawal(");
    expect(replacement).toBeGreaterThan(registry);
    expect(replacement).toBeLessThan(remote);
    expect(body).toContain(".select('user_id').eq('user_id', userId).limit(1).maybeSingle()");
    expect(body).toContain('return mayRevoke ? revokeFedizenToken(conn.access_token, apps) : false;');
    expect(body).toContain(".select('access_token, client_id, cache_generation')");
    expect(body).toContain('p_generation: generation,');
    expect(body).toContain("if (readError) throw new Error('Could not read Fedizen connection.')");
    expect(body).toContain("if (!conn) return { revoked: false };");
    expect(body).toContain("const clientId = conn.client_id === null ? null :");
    expect(body).toContain("if (!UUID.test(expectedConsentGeneration) || generation !== expectedConsentGeneration)");
    // Stale-old-tab requests must not tombstone a NEW grant locally merely
    // because the downstream versioned SQL CAS would reject it.
    const preflight = body.indexOf(".select('cache_generation').eq('user_id', userId).maybeSingle()");
    const localBegin = body.indexOf("const endChange = beginConnectionChange(userId);");
    const staleRefusal = body.indexOf("if (observed.cache_generation !== expectedConsentGeneration)");
    expect(preflight).toBeGreaterThan(0);
    expect(staleRefusal).toBeGreaterThan(preflight);
    expect(localBegin).toBeGreaterThan(staleRefusal);
    expect(localBegin).toBeLessThan(localDelete);
    expect(body).toContain("const fenceUncertainLocalGrant = async () => {");
    expect(body).toContain("await fenceUncertainLocalGrant();");
    expect(body).toContain("if (!observed) {");
    expect(body).toContain("throw new Error('Could not verify Fedizen consent generation.')");
    expect(body).toContain("if (observed.cache_generation !== expectedConsentGeneration)");
    // The confirmed different grant is refused WITHOUT retiring its local
    // bearer; database errors and absent canonical row ARE locally fenced.
    expect(body.indexOf('await fenceUncertainLocalGrant();')).toBeLessThan(
      body.indexOf('if (observed.cache_generation !== expectedConsentGeneration)')
    );

    const fn = readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    expect(fn).toContain('expectedConsentGeneration: z.string().uuid()');
    expect(fn).toContain('disconnect(context.userId, data.expectedConsentGeneration)');
    expect(fn).toContain('consentGeneration: t.cache_generation');
    const browser = readFileSync('src/components/social/useFedizen.ts', 'utf8');
    expect(browser).toContain('const expectedConsentGeneration = safeHome?.consentGeneration;');
    expect(browser).toContain('expectedAtlasUserId: id, expectedConsentGeneration');

    expect(body).not.toContain("await issuingClientId(db, userId)");
    expect(body).toContain('await issuingApps(db, clientId).catch(() => [] as OAuthApp[])');
    // An issuer SQL error, absent row or malformed client id is UNKNOWN,
    // never verified legacy. A known-but-unregistered issuer must also
    // avoid attempting another OAuth application's credentials.
    expect(server).toContain("const clientId = conn.client_id === null ? null :");
    expect(body).toContain("throw new Error('Fedizen consent generation is unavailable.')");
    expect(server).toContain("if (clientId === undefined) return [];");
    expect(server).toContain("if (clientId !== null) {");
    expect(server).toContain("return error ? [] : parseApps(data);");
    // The consent version is explicitly advanced by the OAuth callback;
    // it must not depend on whether the older Phase 10 migration's narrower
    // trigger ran after the v2 migration. Same-bearer consent is still NEW.
    expect(server).toContain('cache_generation: crypto.randomUUID(),');
    expect(server).toContain('upsert({ ...row, client_id: app.client_id })');
    expect(server).toContain('upsert(row)');

    expect(server).toContain("range(0, MAX_REVOKE_APPS - 1)");

    // There may be no slow OAuth registration scan until after the exact
    // owner row has been atomically removed, even for a legacy registration.
    expect(body).toContain('p_grant_sha256: await grantSha256(conn.access_token)');
    expect(body).toContain('p_generation: generation,');
    expect(body).not.toContain("db.rpc('atlas_disconnect_fedizen_grant',");
    expect(body).toContain('if (data !== true) return false;');
    expect(body).not.toContain('await revokeFedizenToken(conn.access_token, await issuingApps(db, userId))');
    expect(body).not.toContain(".eq('access_token', conn.access_token)");
  });
});
