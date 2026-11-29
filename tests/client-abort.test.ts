import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { clientDisconnected } from '../src/lib/client-abort';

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
