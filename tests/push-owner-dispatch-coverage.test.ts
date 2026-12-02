import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Source-contract checks complement executable zero-egress, malformed grant,
// failed cleanup and local-first ordering assertions in push-relay.test.ts.
const functions = readFileSync('src/lib/push.functions.ts', 'utf8');
const relay = readFileSync('src/lib/push/relay.server.ts', 'utf8');

const extract = (body: string, name: string, next: string) => {
  const a = body.indexOf('export async function ' + name + '(');
  const b = body.indexOf('export async function ' + next + '(', a);
  if (a < 0 || b < 0) throw Error('Missing push helper ' + name);
  return body.slice(a, b);
};

describe('P0 push subscription owner-grant mutation fences', () => {
  test('authenticated notification handlers capture canonical owner grant from session', () => {
    expect(functions).toContain('beginOwnerReadBatch(userId, connection)');
    expect((functions.match(/pushOwnerPermit\(context\.userId, t\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(functions).toContain('removeDevice(context.userId, data.endpoint)');
    expect(functions).toContain('assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId)');
  });
  test('remote subscription writes delegate the exact relay permit; withdrawal is SQL-only', () => {
    const register = extract(relay, 'addDevice', 'removeDevice');
    const remove = extract(relay, 'removeDevice', 'setChoice');
    const choice = extract(relay, 'setChoice', 'pushState');
    expect(register).toContain('}, mayWrite)');
    expect(register).toContain('dispatchPermit(row, ownerPermit, enrollment)');
    expect(choice).toContain("'PUT', '/api/v1/push/subscription', { data: { alerts, policy } }, mayWrite)");
    expect(choice).toContain('dispatchPermit(row, ownerPermit)');
    expect(remove).toContain("db.rpc('atlas_push_remove'");
    expect(remove).not.toContain('relayDeps.send');
    expect(relay).toContain("db.rpc('atlas_push_current_relay'");
    expect(relay).toContain("db.rpc('atlas_push_finish'");
  });
});
