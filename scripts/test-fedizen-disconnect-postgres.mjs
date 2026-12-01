/**
 * Two independent PostgreSQL connections verify the disconnect ordering
 * against the REAL service-only CAS migration on a disposable CI database.
 * The remote OAuth call is an entirely local deferred promise: no network.
 *
 * Run: ATLAS_MIGRATION_TEST_DATABASE_URL=postgres://...@localhost:5432/atlas_migration_test
 *      bun scripts/test-fedizen-disconnect-postgres.mjs
 */
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { safeDisposablePostgresUrl } from './disposable-postgres-url.mjs';
import { withdrawThenRevoke } from '../src/lib/fedizen-disconnect-order.ts';
import { createHash } from 'node:crypto';

const url = process.env['ATLAS_MIGRATION_TEST_DATABASE_URL'];
if (!safeDisposablePostgresUrl(url)) {
  throw new Error('Requires exact disposable localhost atlas_migration_test PostgreSQL database');
}
const writer = postgres(url, { max: 1, prepare: false });
const independentReader = postgres(url, { max: 1, prepare: false });
const A = '00000000-0000-4000-8000-000000000001';
const C = '00000000-0000-4000-8000-000000000003';
const hash = token => createHash('sha256').update(token, 'utf8').digest('hex');
let releaseRemote = () => {};
try {
  await writer`INSERT INTO auth.users (id) VALUES (${A}::uuid), (${C}::uuid) ON CONFLICT DO NOTHING`;
  await writer`DELETE FROM public.fedizen_connections WHERE user_id IN (${A}::uuid, ${C}::uuid)`;
  await writer`INSERT INTO public.fedizen_connections (user_id,access_token,scope)
    VALUES (${A}::uuid, 'dummy-old-a', 'read'), (${C}::uuid, 'dummy-active-c', 'read')`;

  let remoteStarted;
  const enteredRemote = new Promise(resolve => { remoteStarted = resolve; });
  const remoteGate = new Promise(resolve => { releaseRemote = resolve; });
  let attemptedRemote = 0;
  const pending = withdrawThenRevoke(
    async () => {
      const [result] = await writer`SELECT public.atlas_disconnect_fedizen_grant(
        ${A}::uuid,${hash('dummy-old-a')}) AS removed`;
      return result.removed;
    },
    async () => {
      attemptedRemote++;
      remoteStarted();
      await remoteGate; // emulate slow/failed OAuth issuer; never send a real request
      return false;
    },
  );

  await enteredRemote;
  // Independently committed visibility, not an in-process Map or the
  // withdrawing SQL connection's own snapshot.
  const [oldA] = await independentReader`SELECT count(*)::int AS count
    FROM public.fedizen_connections WHERE user_id = ${A}::uuid`;
  const [unrelated] = await independentReader`SELECT count(*)::int AS count
    FROM public.fedizen_connections WHERE user_id = ${C}::uuid`;
  assert.equal(oldA.count, 0, 'withdrawn grant must be invisible to a second SQL connection');
  assert.equal(unrelated.count, 1, 'the second owner must remain connected');
  assert.equal(attemptedRemote, 1, 'remote revoke attempted once only AFTER database withdrawal');
  releaseRemote();
  assert.equal(await pending, false, 'failed issuer must not roll back local revocation');
  const [stillGone] = await independentReader`SELECT count(*)::int AS count
    FROM public.fedizen_connections WHERE user_id = ${A}::uuid`;
  assert.equal(stillGone.count, 0);

  // An old caller must never revoke a newly replaced grant if SQL CAS rejects
  // its stale SHA. This also covers a second independent owner remaining live.
  await writer`UPDATE public.fedizen_connections SET access_token = 'dummy-new-c'
    WHERE user_id = ${C}::uuid`;
  let staleRemoteCalls = 0;
  await assert.rejects(withdrawThenRevoke(
    async () => {
      const [result] = await writer`SELECT public.atlas_disconnect_fedizen_grant(
        ${C}::uuid,${hash('dummy-active-c')}) AS removed`;
      return result.removed;
    },
    async () => { staleRemoteCalls++; return true; },
  ), /connection changed during disconnect/);
  assert.equal(staleRemoteCalls, 0);
  const [newGrant] = await independentReader`SELECT count(*)::int AS count
    FROM public.fedizen_connections WHERE user_id = ${C}::uuid
      AND access_token = 'dummy-new-c'`;
  assert.equal(newGrant.count, 1);
  console.log('PASS: two independent SQL sessions prove local CAS precedes slow issuer, with owner/CAS isolation');
} finally {
  releaseRemote();
  await independentReader.end({ timeout: 5 });
  await writer.end({ timeout: 5 });
}
