import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

describe('Fedizen owner connection transitions close active local streams', () => {
  test('cached identity withdrawal fences hubs and direct SSE sockets before returning', () => {
    const source = readFileSync('src/lib/fedizen.server.ts', 'utf8');
    const from = source.indexOf('export async function forgetConnection(');
    const to = source.indexOf('/**\n * Asks Fedizen to revoke', from);
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const body = source.slice(from, to);
    expect(body).toContain('connections.delete(userId)');
    expect(body).toContain('retireAccountGrant(await accountKey(previous.resolved.access_token))');
    expect(body).toContain('localOwnerConnectionChanged(userId)');
    expect(source.slice(source.indexOf('export function beginConnectionChange'), source.indexOf('export async function tokenFor')))
      .toContain('localOwnerConnectionChanged(userId)');
    expect(source).toContain("import { localOwnerConnectionChanged } from './owner-connection-change.server'");
    // Two direct connection-change entry points still await the same shared fence.
    expect(source.slice(source.indexOf('export async function finishConnect'), from))
      .toContain('await forgetConnection(userId)');
    expect(source.slice(source.indexOf('export async function disconnect(')))
      .toContain('await forgetConnection(userId)');
  });
});
