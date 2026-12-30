import { describe, expect, test } from 'bun:test';
import { beginConnectionChange, confirmedFedizenConnectionAbsence, consumeOAuthState, tokenForObservedConnection } from '../src/lib/fedizen.server';
import { fedizenOAuthStateKey, validFedizenOAuthCallback, type FedizenOAuthPurpose } from '../src/lib/fedizen-oauth-state';

type StateRow = { state: string; user_id: string; code_verifier: string; redirect_uri: string; created_at: string };
const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER_SESSION = '22222222-2222-4222-8222-222222222222';

/** Model the actual atomic DELETE + RETURNING filters. */
function stateFixture(rows: StateRow[], fail = false) {
  const db = {
    from(table: string) {
      expect(table).toBe('fedizen_oauth_states');
      let deleting = false, selecting = false;
      const filters = new Map<string, string>();
      let path: string | undefined;
      const builder = {
        delete() { deleting = true; return builder; },
        eq(key: string, value: string) { filters.set(key, value); return builder; },
        like(key: string, pattern: string) { expect(key).toBe('redirect_uri'); path = pattern.slice(1); return builder; },
        select(columns: string) { expect(columns).toBe('*'); selecting = true; return builder; },
        async maybeSingle() {
          if (fail) return { data: null, error: { code: 'DB_UNAVAILABLE' } };
          expect(deleting && selecting).toBe(true);
          expect(filters.has('state')).toBe(true);
          expect(filters.has('user_id')).toBe(true);
          expect(path).toBeTruthy();
          const index = rows.findIndex(row => [...filters].every(([key, value]) =>
            row[key as keyof StateRow] === value) && row.redirect_uri.endsWith(path!));
          if (index < 0) return { data: null, error: null };
          const [data] = rows.splice(index, 1);
          return { data, error: null };
        },
      };
      return builder;
    },
  };
  return { db: db as unknown as Parameters<typeof consumeOAuthState>[0], rows };
}
async function row(user_id: string, state: string, purpose: FedizenOAuthPurpose = 'connect', session = SESSION): Promise<StateRow> {
  return {
    state: (await fedizenOAuthStateKey(purpose, user_id, session, state))!, user_id, code_verifier: 'opaque-verifier',
    redirect_uri: 'https://atlas.example' + (purpose === 'connect' ? '/fedizen/callback' : '/fedizen-sign-in-check'),
    created_at: new Date().toISOString(),
  };
}

describe('Fedizen OAuth state isolation / IDOR regression', () => {
  test('owner, exact Supabase session and purpose are independent state boundaries', async () => {
    const raw = 'state-alice';
    const entry = await row('alice', raw);
    expect(entry.state).not.toBe(raw);
    const fixture = stateFixture([entry]);
    expect(await consumeOAuthState(fixture.db, 'bob', SESSION, raw)).toBeNull();
    expect(await consumeOAuthState(fixture.db, 'alice', OTHER_SESSION, raw)).toBeNull();
    expect(await consumeOAuthState(fixture.db, 'alice', null, raw)).toBeNull();
    expect(await consumeOAuthState(fixture.db, 'alice', SESSION, raw, 'check')).toBeNull();
    expect(fixture.rows).toHaveLength(1);
    expect((await consumeOAuthState(fixture.db, 'alice', SESSION, raw))?.state).toBe(entry.state);
    expect(fixture.rows).toHaveLength(0);
  });
  test('the check and connect namespaces cannot delete each other, even with a matching stored digest', async () => {
    const a = await row('alice', 'a');
    a.redirect_uri = 'https://atlas.example/fedizen-sign-in-check';
    const b = await row('alice', 'b', 'check');
    b.redirect_uri = 'https://atlas.example/fedizen/callback';
    const fixture = stateFixture([a,b]);
    expect(await consumeOAuthState(fixture.db, 'alice', SESSION, 'a')).toBeNull();
    expect(await consumeOAuthState(fixture.db, 'alice', SESSION, 'b', 'check')).toBeNull();
    expect(fixture.rows).toHaveLength(2);
    expect(validFedizenOAuthCallback('https://atlas.example/evil?x=/fedizen/callback','connect')).toBe(false);
  });
  test('one-time consumption prevents concurrent callback replay', async () => {
    const fixture = stateFixture([await row('alice', 'one-time')]);
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      consumeOAuthState(fixture.db, 'alice', SESSION, 'one-time')));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(fixture.rows).toHaveLength(0);
    expect(await consumeOAuthState(fixture.db, 'alice', SESSION, 'one-time')).toBeNull();
  });
  test('database failure fails closed instead of treating the state as valid', async () => {
    const fixture = stateFixture([await row('alice','opaque')], true);
    await expect(consumeOAuthState(fixture.db,'alice',SESSION,'opaque')).rejects.toThrow('Could not atomically consume Fedizen authorization state.');
    expect(fixture.rows).toHaveLength(1);
  });
  test('pre-deployment unbound states must be restarted, not accepted by a new session', async () => {
    const entry = await row('alice','old');
    entry.state = 'old';
    const fixture = stateFixture([entry]);
    expect(await consumeOAuthState(fixture.db,'alice',SESSION,'old')).toBeNull();
    expect(fixture.rows).toHaveLength(1);
  });
});

describe('owner connection presence is not authorization', () => {
  test('only settled fresh database absence counts as disconnected', () => {
    const now = 1000;
    expect(confirmedFedizenConnectionAbsence({ until: now + 1, resolved:null },false,now)).toBe(true);
    expect(confirmedFedizenConnectionAbsence({ until: now, resolved:null },false,now)).toBe(false);
    expect(confirmedFedizenConnectionAbsence({ until: now + 1 },false,now)).toBe(false);
    expect(confirmedFedizenConnectionAbsence(undefined,false,now)).toBe(false);
    expect(confirmedFedizenConnectionAbsence({ until: now + 1, resolved:null },true,now)).toBe(false);
  });
  test('an active grant mutation returns unavailable, never a false disconnection or a grant', async () => {
    const owner = 'connection-presence-fixture';
    const end = beginConnectionChange(owner);
    try { await expect(tokenForObservedConnection(owner)).rejects.toThrow('temporarily unavailable'); }
    finally { end(); }
  });
});
