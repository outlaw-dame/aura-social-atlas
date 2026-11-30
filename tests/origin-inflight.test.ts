import { describe, expect, test } from 'bun:test';
import { OriginInflight } from '../src/lib/origin-inflight';

const deferred = () => {
  let release!: (text: string) => void;
  const promise = new Promise<string>(r => { release = r; });
  return { promise, release };
};

describe('bounded no-retention public-origin HTTP singleflight', () => {
  test('concurrent copies share one fetch, completed answer is NEVER reused', async () => {
    const pool = new OriginInflight<string>(2);
    const gate = deferred();
    let called = 0;
    const loader = () => { called++; return gate.promise; };
    const a = pool.run('host/post', loader);
    const b = pool.run('host/post', loader);
    expect(pool.activeCount()).toBe(1);
    gate.release('old public reply');
    expect(await a).toBe('old public reply');
    expect(await b).toBe('old public reply');
    expect(called).toBe(1);
    expect(pool.activeCount()).toBe(0);
    expect(await pool.run('host/post', async () => 'reply now deleted')).toBe('reply now deleted');
    expect(pool.activeCount()).toBe(0);
  });

  test('saturation fails closed without unbounded promises or poisoning other keys', async () => {
    const pool = new OriginInflight<string>(1);
    const gate = deferred();
    const open = pool.run('host/a', () => gate.promise);
    expect(pool.activeCount()).toBe(1);
    expect(await pool.run('host/b', async () => 'unexpected remote body')).toBeUndefined();
    gate.release('a');
    expect(await open).toBe('a');
    expect(await pool.run('host/b', async () => 'b')).toBe('b');
    expect(pool.activeCount()).toBe(0);
  });

  test('rejections never persist, including synchronous loader errors', async () => {
    const pool = new OriginInflight<string>(1);
    await expect(pool.run('host/a', () => { throw new Error('network'); })).rejects.toThrow('network');
    expect(pool.activeCount()).toBe(0);
    await expect(pool.run('host/a', async () => { throw new Error('down'); })).rejects.toThrow('down');
    expect(pool.activeCount()).toBe(0);
    expect(await pool.run('host/a', async () => 'recovered')).toBe('recovered');
  });

  test('invalid unbounded capacity is rejected', () => {
    expect(() => new OriginInflight(0)).toThrow();
    expect(() => new OriginInflight(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => new OriginInflight(65)).toThrow();
  });
});
