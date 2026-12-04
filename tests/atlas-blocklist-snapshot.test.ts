import { describe, expect, test } from 'bun:test';
import { ConditionalBlocklists } from '../src/lib/atlas-blocklist-snapshot.server';
const A = 'a'.repeat(64), B = 'b'.repeat(64);
const full = (revision: string, domains: string[]) => ({ revision, unchanged: false, domains });

describe('conditional blocklist evidence', () => {
  test('same owner reuses only a canonically confirmed revision; other owners cannot borrow it', async () => {
    const calls: (string | null)[][] = [];
    const c = new ConditionalBlocklists(async (owner, rev) => {
      calls.push([owner, rev]);
      return rev ? { revision: rev, unchanged: true } : full(owner === 'a' ? A : B, [owner + '.example']);
    });
    const a = await c.read('a'), again = await c.read('a'), b = await c.read('b');
    expect(calls).toEqual([['a', null], ['a', A], ['b', null]]);
    expect(again?.domains).toBe(a?.domains);
    expect(b?.domains).toEqual(['b.example']);
    expect(a?.isCurrent()).toBe(true);
  });
  test('malformed or missing confirmations retire old evidence', async () => {
    let raw: unknown = full(A, ['a.example']);
    const c = new ConditionalBlocklists(async () => raw);
    const a = await c.read('a');
    raw = { revision: B, unchanged: true };
    expect(await c.read('a')).toBeNull();
    expect(a?.isCurrent()).toBe(false);
    raw = { revision: A, unchanged: true };
    expect(await c.read('a')).toBeNull();
    raw = full(A, ['a.example','a.example']);
    expect(await c.read('a')).toBeNull();
    raw = full(A, ['HTTPS://a.example']);
    expect(await c.read('a')).toBeNull();
  });
  test('coalesces concurrent reads, invalidation fences late results', async () => {
    let resolve!: (x: unknown) => void;
    const c = new ConditionalBlocklists(() => new Promise(r => { resolve = r; }));
    const one = c.read('a'), two = c.read('a');
    await Promise.resolve();
    c.invalidate('a');
    resolve(full(A,['old.example']));
    expect(await one).toBeNull();
    expect(await two).toBeNull();
    const fresh = c.read('a');
    await Promise.resolve();
    resolve(full(B,['new.example']));
    expect((await fresh)?.domains).toEqual(['new.example']);
  });
  test('bounded local publication window never turns expired evidence into permission', async () => {
    let now = 1000;
    const c = new ConditionalBlocklists(async () => full(A, ['a.example']), () => now);
    const a = await c.read('a');
    expect(a?.isCurrent()).toBe(true);
    now += 30_000;
    expect(a?.isCurrent()).toBe(false);
    c.invalidate('a');
    expect(a?.isCurrent()).toBe(false);
  });
  test('owner cache has bounded slots and evicted snapshots cannot authorize', async () => {
    const c = new ConditionalBlocklists(async () => full(A, ['a.example']));
    const first = await c.read('first');
    for (let i=0;i<128;i++) expect(await c.read('owner'+i)).not.toBeNull();
    expect(first?.isCurrent()).toBe(false);
  });
});
