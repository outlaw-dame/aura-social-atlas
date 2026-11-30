import { describe, expect, test } from 'bun:test';
import { missingOptionalFedizenConnectionColumn as optional } from '../src/lib/fedizen-connection-schema';

describe('PostgREST and PostgreSQL optional OAuth column migration', () => {
  test('recognizes precisely missing optional columns from either provider', () => {
    expect(optional({ code: '42703', message: 'column cache_generation does not exist' })).toBe(true);
    expect(optional({ code: 'PGRST204', message: "Could not find the 'client_id' column of 'fedizen_connections' in the schema cache" })).toBe(true);
    expect(optional({ code: 'PGRST204', message: "Could not find the 'cache_generation' column of 'fedizen_connections' in the schema cache" })).toBe(true);
  });
  test('unknown, permission and unrelated schema errors cannot trigger a fallback', () => {
    expect(optional(null)).toBe(false);
    expect(optional({ code: '23505', message: 'conflict on client_id' })).toBe(false);
    expect(optional({ code: '42501', message: 'permission denied for client_id' })).toBe(false);
    expect(optional({ code: 'PGRST204', message: "Could not find the 'access_token' column in schema cache" })).toBe(false);
    expect(optional({ code: '42703', message: 'unrelated column does not exist' })).toBe(false);
    expect(optional({ code: 'PGRST204', message: 'runtime exception; client_id invalid value' })).toBe(false);
  });
});
