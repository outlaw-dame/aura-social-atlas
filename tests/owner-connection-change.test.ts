import { describe, expect, test } from 'bun:test';
import {
  localOwnerConnectionChanged, onLocalOwnerConnectionChange,
} from '../src/lib/owner-connection-change.server';

describe('process-local owner change hooks', () => {
  test('notifies the requested owner and removes callbacks on unsubscribe', () => {
    const calls: string[] = [];
    const off = onLocalOwnerConnectionChange(owner => { calls.push(owner); });
    try {
      localOwnerConnectionChanged('owner-1');
      expect(calls).toEqual(['owner-1']);
    } finally { off(); }
    localOwnerConnectionChanged('owner-2');
    expect(calls).toEqual(['owner-1']);
  });

  test('an optional stream exception cannot interrupt the remaining owner cleanup', () => {
    const calls: string[] = [];
    const warn = console.warn;
    console.warn = () => {};
    const bad = onLocalOwnerConnectionChange(() => { throw new Error('unavailable stream'); });
    const good = onLocalOwnerConnectionChange(owner => { calls.push(owner); });
    try {
      expect(() => localOwnerConnectionChanged('same-owner')).not.toThrow();
      expect(calls).toEqual(['same-owner']);
    } finally { bad(); good(); console.warn = warn; }
  });
});
