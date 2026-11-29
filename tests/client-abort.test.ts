import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { clientDisconnected } from '../src/lib/client-abort';
import { BoundedFailureLog } from '../src/lib/bounded-failure-log';

describe('SSR disconnect response classification', () => {
  test('recognizes a client-closed socket behind a fetch/HTTP error without logging private error contents', () => {
    const e = Object.assign(new Error('request ended'), {
      cause: Object.assign(new Error('aborted'), { code: 'ECONNRESET' }),
    });
    expect(clientDisconnected(e, true)).toBe(true);
    expect(clientDisconnected({ cause: { cause: { name: 'AbortError', message: 'This operation was aborted' } } }, true)).toBe(true);
    expect(clientDisconnected({ code: 'ECONNRESET' }, true)).toBe(true);
  });
  test('an upstream socket reset or AbortError does not imply that the incoming browser disconnected', () => {
    expect(clientDisconnected({ code: 'ECONNRESET' }, false)).toBe(false);
    expect(clientDisconnected({ name: 'AbortError' }, false)).toBe(false);
    expect(clientDisconnected({ message: 'aborted' }, false)).toBe(false);
    expect(clientDisconnected({ cause: { code: 'ECONNRESET' } }, false)).toBe(false);
  });
  test('does not mistake an upstream timeout, ordinary HTTP error or deep unbounded cause chain for a disconnect', () => {
    expect(clientDisconnected({ name: 'TimeoutError', code: 'ETIMEDOUT', message: 'aborted' }, true)).toBe(false);
    expect(clientDisconnected(Object.assign(new Error('request failed'), { statusCode: 500 }), true)).toBe(false);
    expect(clientDisconnected(null, true)).toBe(false);
    expect(clientDisconnected({ cause: { cause: { cause: { cause: { cause: { name: 'AbortError' } } } } } }, true)).toBe(false);
  });
  test('handles circular causes without repeated traversal, and routes disconnect before HTML fallback', () => {
    const c: { cause?: unknown } = {};
    c.cause = c;
    expect(clientDisconnected(c, true)).toBe(false);
    const start = readFileSync('src/start.ts', 'utf8');
    expect(start.indexOf('clientDisconnected(error, request.signal.aborted)')).toBeLessThan(start.indexOf('renderErrorPage()'));
    expect(start).toContain('status: 499');
  });
});


describe('bounded redacted SSR error reporting', () => {
  test('a 1000-request failure burst emits at most ten lines, then one count-only summary', () => {
    const logs: { message: string; counters?: { count: number } }[] = [];
    const logger = new BoundedFailureLog((message, counters) => logs.push({ message, counters }));
    for (let i = 0; i < 1_000; i++) logger.record(10_000 + i);
    expect(logs).toHaveLength(10);
    expect(logs.every(l => l.message === 'Atlas unhandled request failure (details suppressed)')).toBe(true);
    logger.record(70_000);
    expect(logs).toHaveLength(12);
    expect(logs[10]).toEqual({ message: 'Atlas unhandled request failures suppressed',
      counters: { count: 990 } });
    expect(logs[11]?.message).toBe('Atlas unhandled request failure (details suppressed)');
    expect(JSON.stringify(logs)).not.toContain('secret token');
  });

  test('unavailable logging sink does not make server error handling throw', () => {
    const logger = new BoundedFailureLog(() => { throw new Error('cannot log'); }, 1, 1);
    expect(() => {
      logger.record(1);
      logger.record(1);
      logger.record(2);
    }).not.toThrow();
  });

  test('error middleware uses bounded logging instead of per-error console writes', () => {
    const start = readFileSync('src/start.ts', 'utf8');
    expect(start).toContain('serverFailureLog.record()');
    expect(start).not.toContain("console.error('Atlas unhandled request failure");
  });
});
